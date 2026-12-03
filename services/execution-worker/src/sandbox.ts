import { spawn } from 'child_process';
import { logger } from '@code-execution/logger';
import { dockerSpawnFailures } from '@code-execution/metrics';
import { redis, redisPub } from './redis.js';
import {
  Language,
  StreamChunk,
  QUEUE_KEYS,
  MAX_RESULT_OUTPUT_BYTES,
  MAX_STREAM_OUTPUT_BYTES,
  MAX_STREAM_CHUNK_BYTES,
  STREAM_RETENTION_COUNT
} from '@code-execution/contracts';

export interface SandboxResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  compileFailed: boolean;
  timedOut: boolean;
  oomKilled: boolean;
  outputTruncated: boolean;
  streamOutputLimitExceeded: boolean;
  executionTimeMs: number;
  memoryUsedBytes: number | null;
  // Timing breakdown — split the 488ms black box into components
  containerInitMs: number;  // docker spawn → first byte of output (Docker cold start + image load + runtime init)
  codeRuntimeMs: number;    // first byte → container exit (actual code execution)
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf-8');
}

function appendWithinCap(current: string, next: string): { value: string; truncated: boolean } {
  const currentBytes = byteLength(current);
  if (currentBytes >= MAX_RESULT_OUTPUT_BYTES) {
    return { value: current, truncated: next.length > 0 };
  }

  const remaining = MAX_RESULT_OUTPUT_BYTES - currentBytes;
  const nextBytes = Buffer.from(next, 'utf-8');
  if (nextBytes.length <= remaining) {
    return { value: current + next, truncated: false };
  }

  let end = remaining;
  while (end > 0 && (nextBytes[end] & 0xc0) === 0x80) end--;
  return {
    value: current + nextBytes.subarray(0, end).toString('utf-8'),
    truncated: true
  };
}

function runDockerCommand(args: string[]): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn('docker', args);
    child.on('error', (err) => {
      logger.warn({ err, args }, 'Failed to start docker helper command');
      resolve(null);
    });
    child.on('close', (code) => resolve(code));
  });
}

async function removeStaleContainer(containerName: string, jobId: string): Promise<void> {
  const code = await runDockerCommand(['rm', '-f', containerName]);
  if (code === 0) {
    logger.warn({ jobId, containerName }, 'Removed stale sandbox container before retry');
  } else if (code !== null && code !== 1) {
    logger.warn({ jobId, containerName, code }, 'docker rm -f returned non-standard exit code before sandbox start');
  }
}

function splitForStream(text: string): string[] {
  if (byteLength(text) <= MAX_STREAM_CHUNK_BYTES) return [text];

  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    let end = Math.min(remaining.length, MAX_STREAM_CHUNK_BYTES);
    while (end > 1 && byteLength(remaining.slice(0, end)) > MAX_STREAM_CHUNK_BYTES) {
      end = Math.floor(end * 0.9);
    }
    const lastUnit = remaining.charCodeAt(end - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) end--;
    chunks.push(remaining.slice(0, end));
    remaining = remaining.slice(end);
  }
  return chunks;
}

// The Compose worker already uses this Docker proxy. A short job may exit
// between samples. The highest observed usage is a lower bound on peak container memory.
function observeContainerMemory(name: string) {
  const host = process.env.DOCKER_HOST;
  let observed: number | null = null;
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  if (host?.startsWith('tcp://') && !process.env.DOCKER_TLS_VERIFY) {
    const endpoint = host.replace(/^tcp:/, 'http:') + '/containers/' +
      encodeURIComponent(name) + '/stats?stream=false&one-shot=true';
    const sample = async () => {
      try {
        const response = await fetch(endpoint, { signal: stop.signal });
        if (response.ok) {
          const stats = await response.json() as { memory_stats?: { usage?: number } };
          const bytes = stats.memory_stats?.usage;
          if (typeof bytes === 'number' && bytes > 0) observed = Math.max(observed ?? 0, bytes);
        } else {
          await response.body?.cancel();
        }
      } catch {
        // Container removal and optional telemetry must never fail a job.
      } finally {
        if (!stop.signal.aborted) timer = setTimeout(sample, 250);
      }
    };
    timer = setTimeout(sample, 250);
  }
  return () => {
    stop.abort();
    clearTimeout(timer);
    return observed;
  };
}

export async function runInSandbox(
  jobId: string,
  code: string,
  language: Language,
  stdin = ''
): Promise<SandboxResult> {

  const containerName = 'sub_' + jobId;
  const images: Record<Language, string> = {
    python: 'coderelay-python', javascript: 'coderelay-javascript', cpp: 'coderelay-cpp'
  };
  if (!Object.hasOwn(images, language)) throw new Error('Unsupported runner language');
  const imageName = images[language];
  const timeoutMs = language === 'cpp' ? 10000 : 5000;
  const memory = language === 'cpp' ? '256m' : '128m';
  const streamKey = QUEUE_KEYS.STREAM(jobId);

  const dockerArgs = [
    'run',
    '-i', '--pull', 'never',
    '--rm',
    '--name', containerName,
    '--network', 'none',
    '--cpus', '1',
    '--memory', memory,
    '--memory-swap', memory,
    '--pids-limit', '50',
    '--read-only',
    '--tmpfs', '/tmp:rw,size=32m,mode=1777',
    '--user', 'runner',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    imageName
  ];

  logger.info({ jobId, containerName, language }, 'Spawning Docker sandbox container');

  const startTime = performance.now();
  let stdoutAccumulator = '';
  let stderrAccumulator = '';
  let timedOut = false;
  let oomKilled = false;
  let totalStreamBytes = 0;
  let outputTruncated = false;
  let streamOutputLimitExceeded = false;
  let awaitingCompilerPhase = language === 'cpp';
  let compileFailed = false;
  let publishQueue = Promise.resolve();

  const publishChunk = (type: 'stdout' | 'stderr' | 'system', data: string) => {
    const chunk: StreamChunk = { type, data, timestamp: Date.now() };
    const serialized = JSON.stringify(chunk);
    publishQueue = publishQueue
      .then(async () => {
        await redis.xadd(streamKey, 'MAXLEN', '~', STREAM_RETENTION_COUNT, '*', 'payload', serialized);
        await redisPub.publish(streamKey, serialized);
      })
      .catch((err) => {
        logger.error({ err, jobId }, 'Failed to persist or publish stream chunk');
      });
  };

  const killContainer = (reason: string) => {
    logger.warn({ jobId, containerName, reason }, 'Killing sandbox container');
    const killer = spawn('docker', ['kill', containerName]);
    killer.on('error', (err) => logger.error({ err, jobId, containerName }, 'Failed to start docker kill'));
    killer.on('close', (code) => {
      if (code !== 0) logger.warn({ jobId, containerName, code }, 'docker kill exited non-zero');
    });
  };

  await removeStaleContainer(containerName, jobId);

  const spawnIssuedAt = performance.now();
  let firstOutputAt: number | null = null;

  const child = spawn('docker', dockerArgs);

  const finishMemorySample = observeContainerMemory(containerName);
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    killContainer('timeout');
  }, timeoutMs);

  const handleOutput = (type: 'stdout' | 'stderr', data: string, accumulator: string): string => {
    if (firstOutputAt === null) firstOutputAt = performance.now();
    if (streamOutputLimitExceeded) return accumulator;
    let text = data;
    // Only the launcher's first stdout byte precedes execution of C++ user code.
    if (type === 'stdout' && awaitingCompilerPhase && text.length) {
      awaitingCompilerPhase = false;
      compileFailed = text[0] === 'F';
      if (compileFailed || text[0] === 'R') text = text.slice(1);
    }

    if (text.length === 0) return accumulator;

    const incomingBytes = byteLength(text);
    if (totalStreamBytes + incomingBytes > MAX_STREAM_OUTPUT_BYTES) {
      streamOutputLimitExceeded = true;
      logger.warn({ jobId, totalStreamBytes: totalStreamBytes + incomingBytes }, 'Stream output cap exceeded');
      publishChunk('system', 'OUTPUT_LIMIT_EXCEEDED: container killed after exceeding 1 MB stream output cap');
      killContainer('stream-output-limit');
      return accumulator;
    }

    totalStreamBytes += incomingBytes;
    for (const chunk of splitForStream(text)) {
      publishChunk(type, chunk);
    }

    const capped = appendWithinCap(accumulator, text);
    if (capped.truncated) outputTruncated = true;
    return capped.value;
  };

  child.stdout.setEncoding('utf8').on('data', (data: string) => { stdoutAccumulator = handleOutput('stdout', data, stdoutAccumulator); });
  child.stderr.setEncoding('utf8').on('data', (data: string) => { stderrAccumulator = handleOutput('stderr', data, stderrAccumulator); });

  return new Promise<SandboxResult>((resolve, reject) => {
    child.on('error', (err) => {
      clearTimeout(timeoutTimer);
      finishMemorySample();
      dockerSpawnFailures.inc();
      reject(err);
    });

    child.stdin.on('error', (err) => {
      logger.warn({ err, jobId }, 'Sandbox stdin error');
    });

    try {
      const source = Buffer.from(code);
      const input = Buffer.from(stdin);
      const header = Buffer.alloc(8);
      header.writeUInt32BE(source.length, 0);
      header.writeUInt32BE(input.length, 4);
      child.stdin.end(Buffer.concat([header, source, input]));
    } catch (err) {
      clearTimeout(timeoutTimer);
      finishMemorySample();
      dockerSpawnFailures.inc();
      reject(err);
      return;
    }

    child.on('close', async (code) => {
      clearTimeout(timeoutTimer);
      const memoryUsedBytes = finishMemorySample();
      const containerExitAt = performance.now();
      const executionTimeMs = Math.round(containerExitAt - startTime);

      // Timing breakdown
      const containerInitMs = firstOutputAt !== null
        ? Math.round(firstOutputAt - spawnIssuedAt)
        : executionTimeMs; // no output → container init covers everything
      const codeRuntimeMs = firstOutputAt !== null
        ? Math.round(containerExitAt - firstOutputAt)
        : 0;

      if (code === 137 && !timedOut && !streamOutputLimitExceeded) oomKilled = true;

      await publishQueue;
      resolve({
        exitCode: code,
        stdout: stdoutAccumulator,
        stderr: stderrAccumulator,
        timedOut,
        oomKilled,
        outputTruncated,
        streamOutputLimitExceeded,
        executionTimeMs,
        memoryUsedBytes,
        compileFailed,
        containerInitMs,
        codeRuntimeMs
      });
    });
  });
}