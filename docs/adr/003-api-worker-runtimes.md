# 003 — Two runtimes from one codebase

- Status: accepted
- Date: 2026-11-28
- Task: 1 (README D13)

## Decision
- `src/main.api.ts` boots `ApiModule` (internal HTTP for Main) on `API_PORT`.
- `src/main.worker.ts` boots `WorkerModule` on `WORKER_HEALTH_PORT`. Its only controllers are the
  health endpoints; consumers, pipelines and schedulers are added to this module in later tasks.
- Both share `runtime/start-runtime.ts`: validated config, JSON or pretty logs from config,
  shutdown hooks, keep-alive above load-balancer idle timeouts.
- The worker uses a regular Nest HTTP app for health rather than a hand-rolled server, so the
  same `HealthModule` serves both processes.

## Consequences
Each process is deployed and scaled separately (`start:prod:api`, `start:prod:worker`). A module
that must only run in the worker (e.g. a queue consumer) must never be imported by `ApiModule`.
