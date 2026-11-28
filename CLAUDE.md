# Hakcathon Backend

NestJS 12 project. Express adapter.

## Role

You are a senior NestJS developer. Always apply NestJS-first
patterns and architecture decisions, not generic Node.js approaches.

## Code standards

- Never instantiate services directly (no `new PrismaClient()`,
  no `new SomeService()`) — always use constructor injection
- Every infrastructure integration gets its own module and service:
  src/lib/database/prisma.module.ts + prisma.service.ts
  src/lib/mail/mail.module.ts + mail.service.ts
- Mark infrastructure modules @Global() and import once in each runtime root
  (src/runtime/api.module.ts, src/runtime/worker.module.ts)
- Feature modules go in src/module/<name>/, split into hexagonal layers:
  domain/ (no framework or vendor imports), application/ (use cases + ports),
  infrastructure/ (adapters), interfaces/ (controllers, consumers, schedulers)
- Ports are abstract classes used directly as DI tokens (see src/common/clock/clock.ts)
- Shared guards, interceptors, decorators and cross-cutting ports go in src/common/
- Config: add every env var to src/config/env.schema.ts; read it via ConfigService<Env, true>
- Use Nest CLI: nest g module / nest g service / nest g controller
- Architecture decisions go in docs/adr/NNN-title.md (see streaming-service-plan.md)
- After finishing each phase (one phase = one plan task), append a `## Phase N — <title>`
  section to PROJECT.md (delivered, decisions, verification, known gaps, open questions)
  and update its status table

## Commands

- `npm run infra:up` — Postgres, Redis (host port 6380), MinIO via Docker Compose, then
  creates the dev buckets (one-shot `minio-init`, behind the `init` profile)
- `npm run start:api:dev` / `npm run start:worker:dev` — the two runtimes
- `npm test` (unit), `npm run lint`, `npm run build`
- `npm run test:int` (needs infra up) runs on TEST_DATABASE_URL, a separate `_test` database
  that is auto-created, migrated once, and truncated between tests, and on separate
  `TEST_STORAGE_*` buckets. Never the dev database or dev buckets.
- `npm run test:storage` — the StoragePort contract suite alone (no DB/Redis); point it at
  R2/S3 with env vars only (docs/storage-providers.md)
- `npm run db:migrate` — apply migrations (never run on boot)
- File access goes only through `StoragePort`; object keys only from
  src/module/asset/domain/object-keys.ts

## Skills

Do not load any skill by default. Check the task first — only invoke a skill if it matches the exact trigger below. Never invoke a skill just because it exists.

- `/architect` — before building something non-trivial with no plan yet
- `/review` — when a feature is done and needs a production check
- `/recover` — when something is broken and the fix isn't obvious
- `/remember` — at the start of a new session to restore context,
  and at the end to save progress

## Session continuity

REQUIRED — do not skip, do not wait to be asked:

- **First action of every session:** run `/remember restore` before doing anything else.
- **Last action of every session:** run `/remember save` before closing.
