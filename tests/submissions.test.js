import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const base = process.env.BASE_URL ?? 'http://localhost:8000';
const headers = { 'Content-Type': 'application/json', 'X-API-Key': process.env.API_KEY };
function submit(body) {
  return fetch(base + '/submissions', { method: 'POST', headers, body: JSON.stringify(body) });
}
async function run(language, code, stdin) {
  const response = await submit({ language, code, stdin });
  assert.equal(response.status, 201);
  const { jobId } = await response.json();
  for (let i = 0; i < 150; i++) {
    const detail = await (await fetch(base + '/submissions/' + jobId, { headers })).json();
    if (['COMPLETED', 'FAILED', 'TIMEOUT'].includes(detail.status)) {
      assert.equal(detail.stdin, stdin ?? '');
      return detail;
    }
    await delay(200);
  }
  assert.fail('Job never reached a terminal state');
}

const programs = {
  python: 'import sys; sys.stdout.write(sys.stdin.read())',
  javascript: 'process.stdout.write(require("fs").readFileSync(0))',
  cpp: '#include <iostream>\nint main() { std::cout << std::cin.rdbuf(); }',
};
for (const [language, program] of Object.entries(programs)) {
  test(language + ' preserves multiline UTF-8 and literal shell characters', async () => {
    const input = 'hello \u{1f30d}\n"$USER" & | ;\n___MEM_PEAK___: 123\n';
    const result = await run(language, program, input);
    assert.equal(result.status, 'COMPLETED', result.stderr);
    assert.equal(result.stdout, input);
  });
}
test('omitted and empty input both deliver EOF', async () => {
  for (const stdin of [undefined, '']) {
    const result = await run('python', programs.python, stdin);
    assert.equal(result.status, 'COMPLETED');
    assert.equal(result.stdout, '');
  }
});
test('C++17 diagnostics and exit codes identify the failed phase', async () => {
  const broken = await run('cpp', 'int main( {');
  assert.equal(broken.errorCategory, 'SYNTAX_ERROR');
  assert.match(broken.stderr, /error:/);
  const failed = await run('cpp', '#include <cstdio>\nint main(){ puts("F"); return 42; }');
  assert.equal(failed.errorCategory, 'RUNTIME_ERROR');
  assert.equal(failed.exitCode, 42);
  assert.equal(failed.stdout, 'F\n');
});
test('C++ time budget covers the program', async () => {
  assert.equal((await run('cpp', '#include <unistd.h>\nint main(){ sleep(15); }')).status, 'TIMEOUT');
});
test('gateway validates language and UTF-8 input size', async () => {
  assert.equal((await submit({ language: 'ruby', code: '1' })).status, 400);
  assert.equal((await submit({ language: 'python', code: 'pass', stdin: 42 })).status, 400);
  const limit = Number(process.env.MAX_STDIN_BYTES ?? 65536);
  assert.equal((await submit({ language: 'python', code: 'pass', stdin: '\u00e9'.repeat(Math.floor(limit/2)+1) })).status, 400);
  assert.equal((await run('python', 'pass', 'x'.repeat(limit))).status, 'COMPLETED');
});
test('upgrading a legacy table supplies empty input and is repeatable', () => {
  const migration = readFileSync(new URL('../infra/migrations/004-submission-stdin.sql', import.meta.url), 'utf8');
  const sql = 'BEGIN; CREATE TEMP TABLE submissions(id int); INSERT INTO submissions VALUES(1);\n' +
    migration + migration + "SELECT count(*) FROM submissions WHERE stdin = ''; ROLLBACK;";
  const result = execFileSync('docker', ['exec', '-i', 'execution_postgres', 'psql', '-U', 'postgres',
    '-d', 'code_execution', '-v', 'ON_ERROR_STOP=1', '-Atq'], { input: sql, encoding: 'utf8' });
  assert.equal(result.trim(), '1');
});

test('C++ container retains Docker isolation and cleanup', async () => {
  const response = await submit({ language: 'cpp', code: '#include <unistd.h>\\nint main(){sleep(3);}' });
  assert.equal(response.status, 201);
  const { jobId } = await response.json();
  const name = 'sub_' + jobId;
  let config;
  for (let i = 0; i < 40 && !config; i++) {
    await delay(100);
    try {
      config = JSON.parse(execFileSync('docker', ['inspect', name], { stdio: ['ignore', 'pipe', 'ignore'] }))[0];
    } catch { /* container is still being created */ }
  }
  assert.ok(config);
  const host = config.HostConfig;
  assert.equal(config.Config.User, 'runner');
  assert.equal(host.NetworkMode, 'none');
  assert.equal(host.ReadonlyRootfs, true);
  assert.equal(host.Privileged, false);
  assert.equal(host.PidsLimit, 50);
  assert.equal(host.Memory, 256 * 1024 * 1024);
  assert.equal(host.MemorySwap, host.Memory);
  assert.equal(host.NanoCpus, 1_000_000_000);
  assert.ok(host.CapDrop.some(cap => cap.endsWith('ALL')));
  assert.ok(host.SecurityOpt.includes('no-new-privileges'));
  assert.ok(host.Tmpfs['/tmp'].includes('size=32m'));
  assert.deepEqual(host.Binds ?? [], []);
  assert.equal(host.AutoRemove, true);
});
