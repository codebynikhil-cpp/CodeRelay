# CodeRelay — Distributed Code Execution Platform

CodeRelay runs Python, JavaScript and C++17 submissions with custom standard input and streams their output to a React and Monaco workspace. A client receives a job ID immediately while a worker handles compilation and execution in a short-lived Linux container.

![CodeRelay executing the C++ addition example with input 10 20 and output 30](docs/workspace.png)

## Architecture

```mermaid
flowchart LR
    UI[Browser or CLI] -->|code, language, stdin| API[Fastify gateway]
    API -->|persist submission| DB[(PostgreSQL)]
    API -->|enqueue| Q[(Redis lists)]
    Q -->|atomic move to processing| W[Execution worker]
    W -->|two lengths + UTF-8 bytes| R[Python / Node / GCC sandbox]
    R -->|stdout and stderr| W
    W -->|stream and publish| S[(Redis Streams + Pub/Sub)]
    S -->|gateway WebSocket| UI
    W -->|result transaction| DB
    M[System monitor] -->|recover pending rows| DB
    M -->|retry or dead letter| Q
```

The Node.js and TypeScript services expose Prometheus metrics. Grafana dashboards are included in Compose. See the [architecture diagrams](docs/architecture-diagram.md), [design decisions](docs/decisions/05-multilingual-submissions.md) and [interview and rebuild guide](docs/interview-guide.md).

## Run locally

Use Node.js 20 or later, npm and Docker with Linux containers. Run these commands from the repository root.

```sh
npm ci
npm run build:shared
npm run build
npm run docker:build:runners
docker compose -f infra/docker-compose.yml -f infra/docker-compose.services.yml up -d --build --scale execution-worker=3
npm run dev:web
```

Open the local Vite URL printed in the terminal (usually http://localhost:5173). The gateway listens on port 8000. Select **C++17 → Add numbers → Run Code**. With input `10 20`, the program prints `30`. Selecting the job in Recent Jobs restores its source and input.

**Existing database volumes** need the additive migration before starting the updated gateway or monitor. Start PostgreSQL with the infrastructure Compose file, then run the following in PowerShell. On a POSIX shell use `cat` in place of `Get-Content`. Rebuild the worker and runner images together when upgrading because they share a wire protocol.

```powershell
Get-Content infra/migrations/004-submission-stdin.sql | docker exec -i execution_postgres psql -v ON_ERROR_STOP=1 -U postgres -d code_execution
```

## Submit a job

Send JSON to `POST /submissions` with the `X-API-Key` header. The inherited Compose demo and Vite proxy use `test-api-key` locally. Browser requests go through the Vite server. For the CLI, set the `API_KEY` environment variable first.

```json
{"language":"cpp","code":"#include <iostream>\nint main(){int a,b; std::cin >> a >> b; std::cout << a+b;}","stdin":"10 20"}
```

A successful submission returns HTTP 201 with `jobId` and `status: "PENDING"`. Use `GET /submissions/:id` for the saved result and `/stream/:jobId` for WebSocket output. From the command line, `node run-file.js main.cpp input.txt` reads the second file as stdin. Omit the second file for empty input. See the [API reference](docs/api-reference.md).

## Tests

Build the shared packages first. Run `npm run typecheck` and `npm run build`. Against a dedicated local Compose stack with three workers and `API_KEY` set, run `npm run test:submissions` and `node test-ws.js`. Run `npm run test:failure` in Bash with Python 3 on an isolated Linux Docker engine. The failure suite kills a test worker and deliberately exercises container resource limits. To stop this stack, run `npm run stop:all`.

## Security and limitations

- A fixed language allowlist selects locally built images. Jobs run as a non-root user, without networking, Docker socket access or host source mounts. The root filesystem is read-only. The worker drops all capabilities, sets no-new-privileges and caps CPU, memory, process count and output.
- C++ compilation and execution share a 10-second deadline and 256 MiB memory budget. Python and JavaScript have 5 seconds and 128 MiB. All three get one CPU, 50 processes and a 32 MiB tmpfs. Container startup counts towards the deadline.
- New jobs default to 64 KiB of UTF-8 stdin. Set `MAX_STDIN_BYTES` on the gateway (0–262144). Source and input are stored in PostgreSQL and queued in Redis. Jobs on this shared-key demo are visible to other clients with the key.
- Observed memory is the largest available Docker sample. Short jobs can finish between samples. Exit 137 is a heuristic for possible OOM. Containers share a kernel, and the trusted worker has access to the Docker control plane. Use an isolated development machine for untrusted workloads.
- PostgreSQL and Redis have independent commits. Recovery can run a submission again. The inherited startup scan resets running jobs and only rebuilds an empty pending queue. Avoid restarting the monitor during active work. Historical benchmarks describe the upstream version.

## Origin and contributions

CodeRelay enhancements are maintained by **Nikhil Kumar (codebynikhil-cpp)**. The original gateway, workers, monitor, reliability mechanisms, stream replay, React editor, observability and historical benchmark reports come from [sathvik1610/Distributed-Code-Execution-Platform](https://github.com/sathvik1610/Distributed-Code-Execution-Platform), revision `06434ab`. Its Git history is preserved locally.

The CodeRelay changes add C++17 compilation, separate source and stdin transport, durable input recovery, a three-language coding workspace, Docker-based memory observation and multilingual regression coverage. Upstream reuse permission remains unconfirmed. Public redistribution is pending permission and maintainer review.
