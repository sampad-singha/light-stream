# 006 — Validated config and health endpoints

- Status: accepted
- Date: 2026-11-28
- Task: 1

## Decision
- `@nestjs/config` with a zod schema (`src/config/env.schema.ts`). Invalid or missing values stop
  the process at boot. Read values through `ConfigService<Env, true>` with `{ infer: true }`;
  modules that need config in their options use `forRootAsync`.
- `@nestjs/terminus`, on both runtimes:
  - `GET /health/live`: no dependency checks.
  - `GET /health/ready`: database and Redis, each with `HEALTH_CHECK_TIMEOUT_MS`; 503 on failure.
  - On SIGTERM, readiness answers 503 for `SHUTDOWN_GRACE_MS` before shutdown.
- The storage readiness check is added in Task 3 together with `StoragePort` (not built ahead).
- Redis uses `enableOfflineQueue: false` so a ping fails fast instead of waiting for reconnect.
