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
- `npm run db:migrate` — apply migrations (never run on boot). Write migrations that work on
  a non-empty table (the test DB keeps rows between runs)
- File access goes only through `StoragePort`; object keys only from
  src/module/asset/domain/object-keys.ts
- `npm run keys:generate` — local Ed25519 service-token keypair (private key in git-ignored
  `.keys/`, public key into .env); `npm run token:dev` — a token for curl (docs/service-auth.md)
- `npm run openapi:generate` after any API change, and commit docs/openapi.json;
  `npm run openapi:check` (CI) fails if it is stale. Breaking changes need a new API version

## Internal API rules

- Routes are `/internal/v{n}/…` (global prefix + URI versioning, set in
  src/runtime/configure-api-app.ts); controllers declare `version: '1'`
- Every route requires a service token (global guard); only health probes are `@Public()`
- Controllers go in `*HttpModule`s imported by ApiModule only — never by WorkerModule
- Validate with Zod (`@Body({ schema })`, `@Param(name, { schema })`); document responses
  with `@ApiOkResponse({ standardSchema })` and `ApiErrorResponses(...)`
- Throw `ApiError(status, errorCode, message)` or a `DomainError`; never hand-build error bodies
- POSTs that create something: `@IdempotentCreate()` (src/common/http/), never a bare
  `@Idempotent()`: it also converts domain errors inside the idempotency layer, so
  deterministic 4xx are stored and replayed (ADR 016 §6)
- Responses never contain object keys or storage URLs. The one exception: short-lived
  presigned upload URLs in upload instructions (ADR 016)
- Upload limits, the multipart layout and TTLs are `UPLOAD_*` config values; tests use 5 MiB
  parts (vitest.config.int.ts)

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
