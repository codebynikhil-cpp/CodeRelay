# Explaining and rebuilding CodeRelay

## A short introduction

“I extended a distributed code executor with C++17 and standard input. I updated the gateway, worker, database, recovery paths and editor so a retried submission receives the same input. I tested this by killing the worker that claimed a real job.”

Credit the original project for job scheduling, heartbeats, worker claiming, stream replay, result persistence and monitoring. Historical benchmark reports and first-person notes describe the upstream authors' work. Use the CodeRelay test results when discussing the enhancements.

## Follow one job

1. **Submit.** `apps/web/src/App.tsx` collects language, source and stdin. `useSubmission.ts` posts them and opens a WebSocket when the gateway returns the ID. Selecting history fetches the durable job details.
2. **Validate.** `shared/contracts/src/index.ts` defines the three language IDs, queue types, status values and output caps. `submissionRoutes` in `services/api-gateway/src/routes/submissions.ts` checks the request, measures UTF-8 bytes and inserts the row before pushing the payload to Redis.
3. **Claim.** `services/execution-worker/src/index.ts` uses BRPOPLPUSH to move the raw job from pending to its worker-specific processing list. A conditional SQL update claims a pending job. Other workers cannot win the same pending-to-running transition.
4. **Run.** `runInSandbox` in `services/execution-worker/src/sandbox.ts` selects a fixed image, starts Docker with an argument array and writes the binary frame. `runners/launch.py` reads it, prepares fd 0 and starts the interpreter or compiler. A C++ build error returns compiler stderr. A successful compilation hands control to the ELF and preserves its process exit code.
5. **Observe.** The worker stores output chunks in a bounded Redis Stream and publishes them for live subscribers. The gateway replays available entries to a late WebSocket client. The worker samples memory through the Docker proxy. Terminal output flags tell the UI when capture limits applied.
6. **Finish.** The worker writes the result and final submission status in one PostgreSQL transaction, then removes the processing entry. An infrastructure exception can retry the job. User syntax errors, runtime errors and timeouts produce terminal results.
7. **Recover.** Workers refresh a heartbeat every five seconds with a 15-second TTL. A monitor holding the Redis reaper lock examines dead workers' processing lists. It skips terminal jobs, updates recoverable jobs to pending, increments their retry count and requeues the payload. After the retry budget, it records failure and puts the payload in the dead-letter list. `services/system-monitor/src/index.ts` separately handles empty-queue reconstruction on startup.

## Data model and API

`submissions` contains the submission ID, optional user ID, language, source, stdin, status, retry count and timestamps. `stdin TEXT NOT NULL DEFAULT ''` gives a legacy row the same semantics as a new request with no input. `submission_results` references the job ID and has a unique constraint on it. It stores the exit code, stdout, stderr, category, message, elapsed time, optional observed memory, truncation flags and creation time. See [schema](../infra/schema.sql) and [migration](../infra/migrations/004-submission-stdin.sql).

`POST /submissions` accepts `{language, code, stdin?, userId?}`. It returns 201 and a pending job ID. `GET /submissions/:id` returns the saved source, input, status and result. The list endpoint returns summary metadata only. WebSocket messages have a type, data and timestamp. Protected REST and WebSocket endpoints use the shared API key. See the [API reference](api-reference.md).

## Questions to practice

**Why send lengths?** The worker knows the UTF-8 byte length before writing. A decoder can read exactly that many bytes even when programs and input both contain newlines or quotes. The standalone input file starts at offset zero when the program reads it.

**Why compile in Docker?** The compiler itself reads untrusted source and spends CPU and memory. Compilation inside the job container charges both phases to the same budget, and diagnostics use the existing stderr stream.

**Can a program fake a compilation failure by printing F?** The launcher writes its phase byte before it starts the program. After consuming that one byte, the worker treats the remaining stdout as user data. The regression test prints F and exits with 42 to verify the distinction.

**What happens if the worker dies after a result commit?** The processing entry may still exist. Recovery checks the persisted status and skips a terminal job. Death before commit leaves work that can run again. A unique result row and conditional transitions do not guarantee exactly-once execution.

**Why keep two backing stores?** Redis supports a blocking queue and live output delivery. PostgreSQL holds the durable input and result. Their independent writes leave failure windows. A PostgreSQL job queue with row locking would simplify atomic persistence, while shifting queue load onto the database.

**Where would scaling slow down?** Every job starts a container. More workers increase concurrency until the Docker host, compiler CPU, memory or backing stores saturate. Compare queue wait with elapsed sandbox time before choosing a change. Warm workers would trade startup savings for more complicated per-job cleanup and isolation.

**What is the isolation boundary?** Linux namespaces, cgroups, a non-root UID, disabled networking, a read-only root, dropped capabilities and no-new-privileges restrict the program. A trusted worker can still control Docker, and submitted jobs share the host kernel. A VM or microVM would introduce a different trust boundary and more operational cost.

**Which failures remain?** A monitor restart can reset a live job. Startup recovery skips reconstruction when the pending queue already contains work. Memory sampling can miss peaks, and a shared key provides no per-user isolation. Redis and PostgreSQL keep submitted input as ordinary application data. The inherited browser editor loader needs access to its Monaco assets.

## Learning roadmap

1. **Rebuild the contract.** Define the request and test that 32,769 copies of a two-byte character exceed a 64 KiB budget. Draw a frame for source `abc` and stdin `é\n`, then decode it by hand.
2. **Rebuild one runner.** In a local Linux container, decode a frame, redirect fd 0 and run a fixed Python echo program. Check empty input and two input lines with a trailing newline.
3. **Add GCC.** Compile the addition example under the same container limits. Compare a missing semicolon, a program that returns 42 and a sleeping program that reaches the timeout. Explain each observed status.
4. **Rebuild persistence.** Apply the migration twice to a database containing an old row. Follow the same input through the HTTP request, database row, queue payload and details response.
5. **Exercise recovery.** Use the isolated three-worker test stack. Run the worker-crash test, identify the dead worker's processing list and explain why the retried program reads the same bytes.
6. **Rebuild the UI slice.** Implement a stdin textarea, submit a job, show live output and restore a previous run. Demo the addition example end to end without referring to benchmark numbers.

## Four résumé bullets

- Extended a Node.js and TypeScript distributed code executor to support C++17 alongside Python and JavaScript, with sandboxed GCC compilation and separate compiler and runtime failure reporting.
- Implemented byte-framed source and stdin transport across three Docker runners, with UTF-8 byte limits, multiline input support and live stdout/stderr streaming.
- Added a backward-compatible PostgreSQL migration and propagated execution input through Redis retries, crash recovery and dead-letter handling. Verified input preservation by terminating a live worker.
- Enhanced a React and Monaco coding workspace with C++17 examples, custom stdin and restorable submission history. Added Docker Compose regression tests for execution, input validation, database upgrades and container isolation.
