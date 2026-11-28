# Project Progress — Course Academy Streaming Service

A running log of what each phase delivered. One phase = one task from
[streaming-service-plan.md](streaming-service-plan.md). Product context is in [README.md](README.md),
and the reasons behind decisions are in [docs/adr/](docs/adr/).

| Phase | Plan task | Status |
|---|---|---|
| 1 | Task 1 — Project foundation and runtime split | Done (2026-11-28) |
| 2 | Task 2 — Domain model, persistence and state machine | Done (2026-11-28) |
| 3 | Task 3 — Storage abstraction | Done (2026-11-28) |
| 4 | Task 4 — Internal API and service-to-service authentication | Next |

---

## Phase 1 — Project foundation and runtime split

**Completed:** 2026-11-28 · **Plan task:** 1 · **Milestone:** M1 (Skeleton)

### Delivered

**Two runtimes, one codebase**
- `src/main.api.ts` boots `ApiModule`, the internal HTTP API for Main, on `API_PORT` (3000).
- `src/main.worker.ts` boots `WorkerModule` on `WORKER_HEALTH_PORT` (3001). For now its only HTTP routes are the health endpoints.
- Both processes share one startup routine, `src/runtime/start-runtime.ts`:
  - logs as JSON or readable text, set by `LOG_FORMAT` and `LOG_LEVEL`
  - graceful shutdown hooks
  - keep-alive timeouts above typical load-balancer idle times

**Typed configuration (fails fast)**
- `src/config/env.schema.ts` defines every environment variable with Zod and validates it through `@nestjs/config` at startup.
- A missing or invalid variable stops the process before it serves anything.
- Code reads values through `ConfigService<Env, true>`.

**Health checks (`@nestjs/terminus`, on both runtimes)**
- `GET /health/live`: shows the process is up. It checks no dependencies.
- `GET /health/ready`: checks PostgreSQL and Redis, each with a timeout. It answers `503` if either check fails.
- On SIGTERM, readiness answers `503` for `SHUTDOWN_GRACE_MS` so traffic drains before the app closes.
- The storage check is deferred to Task 3 and marked with a TODO.

**Cross-cutting ports (`src/common/`)**
- `Clock`, implemented by `SystemClock`.
- `IdGenerator`, implemented by `UlidIdGenerator`. IDs look like `ast_01JD…`, `upl_…` and `evt_…`. They sort by creation time and stay strictly increasing within the same millisecond.
- Both are provided by the global `CoreModule`.

**Infrastructure modules (`src/lib/`, `@Global()`)**
- `database/`:
  - `PrismaService` uses Prisma ORM 7 with the `pg` driver adapter, and reads `DATABASE_URL` from config.
  - It connects lazily on the first query, so the app boots while the database is down and reports not-ready.
- `redis/`:
  - `RedisService` uses `ioredis` with the offline queue disabled, so health pings fail fast when Redis is down.
  - It logs an outage once, not on every reconnect attempt.

**Local development (vendor-free)**
- `docker-compose.yml` runs three services with health checks:
  - PostgreSQL 17
  - Redis 7 with append-only persistence, on host port 6380
  - MinIO from the `pgsty/minio` community fork, pinned to a release tag
- `.env.example` documents every variable. `.env` is git-ignored.

**Persistence setup**
- Prisma schema at `prisma/schema.prisma`, config in `prisma7.config.ts`. No models yet; they come in Phase 2.
- Migrations run as a separate step with `npm run db:migrate`, never on boot.
- The generated client lives in `src/generated/prisma`. It is git-ignored and regenerated on `postinstall`.

**Tests and CI**
- Unit tests:
  - the env schema: defaults, number coercion, missing or invalid values
  - the ID generator: format, sort order, ordering within one millisecond
- Integration tests run against Compose (`npm run test:int`). They boot both runtimes and check:
  - liveness
  - readiness when everything is up
  - a `503` naming the failing check when Redis is down
- `.github/workflows/ci.yml` installs dependencies, starts Compose, applies migrations, then runs lint, unit tests, integration tests and the build.

**Commands added**
`start:api[:dev]`, `start:worker[:dev]`, `start:prod:api`, `start:prod:worker`, `infra:up`, `infra:down`, `db:migrate`, `db:migrate:dev`, `test:int`.

**Cleanup**
- Removed the sample `AppController`, `AppService`, `AppModule`, `main.ts` and the e2e sample test.
- Removed the sample Prisma `User` and `Post` models and their migration. The remote Prisma Postgres database is no longer used in dev.

### Decisions recorded
- [ADR 001](docs/adr/001-hybrid-module-layout.md): hybrid layout. Infrastructure goes in `src/lib/`; features go in `src/module/<feature>/` with `domain`, `application`, `infrastructure` and `interfaces` folders.
- [ADR 002](docs/adr/002-prisma-orm.md): Prisma ORM 7 with the pg driver adapter.
- [ADR 003](docs/adr/003-api-worker-runtimes.md): separate api and worker runtimes.
- [ADR 004](docs/adr/004-prefixed-ulid-ids.md): prefixed ULID IDs behind the `Clock` and `IdGenerator` ports.
- [ADR 005](docs/adr/005-minio-community-fork.md): the `pgsty/minio` fork, because official MinIO images are no longer published.
- [ADR 006](docs/adr/006-config-and-health.md): validated config and the health endpoints.

### Verification
- `npm run lint`: clean.
- `npm test`: 8 of 8 pass.
- `npm run test:int`: 5 of 5 pass, in 5 consecutive runs.
- `npm run build`: clean.
- Both built processes started with production settings. Both answered `/health/ready` with the database and Redis up, and logged JSON.

### Known gaps
- The drain on SIGTERM has not been tested on Windows, which doesn't send real SIGTERM signals. CI on Linux will be the first real check.
- The CI workflow has not run yet, because the repository has no remote.
- Nothing is committed yet.

### Open questions for Phase 2
1. Should asset status and type be Prisma enums, or plain strings checked in the domain layer?
2. Should `IdempotencyRecord` be added now, even though its middleware comes in Task 4?
3. Should integration tests use a separate test database, or the same Compose database with tables cleared between tests?

---

## Phase 2 — Domain model, persistence and state machine

**Completed:** 2026-11-28 · **Plan task:** 2 · **Milestone:** M1 (Skeleton)

### Answers that shaped this phase
- **Status and type:** stored as Prisma (PostgreSQL) enums, so the database rejects invalid values. The domain keeps its own TypeScript types and the transition rules, and the repositories convert between the two. Prisma types never reach domain code.
- **`IdempotencyRecord`:** the table and repository are created now. The middleware that uses them comes in Task 4.
- **Test database:** a separate `streaming_test` database on the Compose Postgres. Migrations are applied once and tables are cleared between tests. Tests can never run against the dev database.

### Delivered

**Schema and migration** (`prisma/schema.prisma`, `prisma/migrations/…_domain_model`)
- 7 tables:
  - `assets`
  - `upload_sessions`
  - `processing_jobs`
  - `asset_outputs`
  - `outbox_events`
  - `inbox_messages`
  - `idempotency_records`
- 9 PostgreSQL enums for every closed set of values:
  - asset status and type
  - upload mode and session state
  - job pipeline and status
  - output kind
  - outbox status
  - idempotency state
- Constraints:
  - `UNIQUE (asset_id, asset_version)` on the outbox: one event per asset version.
  - Unique object keys on sessions and outputs.
  - One upload session per asset.
  - The inbox is keyed by `(source, message_id)`; idempotency by `(scope, key)`.
- Indexes for later sweepers and reconcilers: assets by `(status, updated_at)`, sessions by `(state, expires_at)`, jobs by `(status, updated_at)`, and the outbox by `(status, next_attempt_at)`.
- Tables and columns use snake_case. Child rows are deleted along with their asset.
- Large files are supported: `expected_size_bytes` is a `BIGINT` column, and a 5 GB value round-trips correctly.

**Domain** (`src/module/asset/domain/`, plain TypeScript with no Nest or Prisma imports)
- `asset-status.ts`:
  - the list of statuses and types
  - the transition table from README §6
  - `canTransition()`
  - the outbox event type for each status reached
  - `isDeliverable()`, true only for `ready`
- `Asset`, the aggregate root:
  - `transitionTo()` is the only way to change status. It rejects moves not on the diagram, increments `version` and records an `AssetStatusChanged` event.
  - Moving to `failed` requires an `errorCode`.
  - An admin retry (`failed → queued`) clears the error code.
  - Creating an asset puts it in `pending_upload` at version 1, with no event.
- `UploadSession`: `open`, then exactly one of `completed`, `expired` or `aborted`. Also has `isExpiredAt()`.
- `ProcessingJob`:
  - counts attempts
  - records checkpoints idempotently, and they survive retries so completed steps are skipped
  - clamps progress to 0–100
  - a stalled `running` job can be taken over by another worker
  - a `succeeded` job cannot start again
- `AssetOutput`: stores the object key only, never a URL.
- Errors carry stable codes: `INVALID_STATE_TRANSITION`, `MISSING_ERROR_CODE`, `CONCURRENCY_CONFLICT` (shared `DomainError` base in `src/common/errors/`).

**Ports** (abstract classes used as DI tokens)
- `TransactionRunner` (`src/common/transaction/`).
- `AssetRepository`, `UploadSessionRepository`, `ProcessingJobRepository`, `AssetOutputRepository` (`src/module/asset/application/ports/`).
- `InboxRepository`, `IdempotencyRepository` (`src/module/reliability/application/ports/`).

**Infrastructure**
- `TransactionalPrisma` (`src/lib/database/`):
  - Runs work in Prisma interactive transactions.
  - Keeps the transaction client in AsyncLocalStorage, so every repository joins a surrounding `run()` automatically.
  - Nested calls join the outer transaction.
- `PrismaAssetRepository`:
  - Updates use optimistic concurrency (`WHERE version = persistedVersion`).
  - In the same transaction, it writes one outbox row per status change: an `evt_` ID, the asset version that change produced, and schema version 1.
  - A stale write throws `ConcurrencyConflictError`.
- Repositories for upload sessions, processing jobs (checkpoints stored as JSON) and outputs (adding the same object key twice is skipped).
- `PrismaInboxRepository.recordIfNew()` and `PrismaIdempotencyRepository.claim()` use `INSERT … ON CONFLICT DO NOTHING`, so exactly one of several concurrent callers wins.
- `prisma-mappers.ts` is the single place where Prisma enums meet domain types. Each mapping is exhaustive in both directions, so adding a value on one side only fails to compile.
- `AssetModule` and `ReliabilityModule` bind each port to its Prisma implementation. Both runtimes import them.
- New ID prefixes: `job_`, `out_`.

**Test database**
- Integration tests use `TEST_DATABASE_URL` (`streaming_test`). Vitest's global setup creates the database if it's missing and runs `prisma migrate deploy` once.
- Every application table is emptied before each test. Test files run one at a time.
- Guards against running on the dev database:
  - The config refuses a database name that doesn't end in `_test`, or that matches `DATABASE_URL`.
  - The truncate helper checks `current_database()` in Postgres before clearing anything.

**CI**
- Sets `TEST_DATABASE_URL`.
- Applies migrations to a fresh database.
- Fails if `schema.prisma` and the migrations differ (`prisma migrate diff --exit-code`).

### Decisions recorded
- [ADR 007](docs/adr/007-prisma-enums-and-domain-types.md): Prisma enums in the database, separate types in the domain.
- [ADR 008](docs/adr/008-transactions-outbox-and-concurrency.md): transactions, outbox writes and optimistic concurrency.
- [ADR 009](docs/adr/009-outbox-event-types.md): an outbox event for every status change.
- [ADR 010](docs/adr/010-separate-test-database.md): a separate, guarded test database.

### Verification
- `npm test`: 110 of 110 pass. That includes all 81 status pairs, each checked against an allowed list written separately in the test: 10 allowed, 71 rejected. A rejected move changes nothing and records nothing.
- `npm run test:int`: 31 of 31 pass. They cover:
  - round-trips for every repository
  - outbox rows written with the right versions
  - a stale write rejected without its events
  - exactly one winner between two concurrent writers
  - a rolled-back transaction removing both the asset change and its outbox row
  - the database rejecting an invalid status or type from raw SQL
  - duplicate deliveries and claims handled correctly under concurrency, and an inbox entry forgotten when its transaction rolls back
  - checkpoints round-tripping
  - child rows deleted along with their asset
- The guards were tested on purpose: pointing `TEST_DATABASE_URL` at the dev database, or making it equal to `DATABASE_URL`, stops the run before any test starts. After the test runs, the dev database still has 0 assets.
- `prisma migrate diff`: no difference between the migrations and the schema.
- `npm run lint` and `npm run build`: clean. No Nest, Prisma or vendor imports in any `domain/` or `application/` folder.

### Known gaps
- `Asset` has no methods yet to set metadata, attach or detach, or set the profile version. Those come with their tasks (8, 13 and 9).
- No outbox reader yet. The dispatcher comes in Task 11.
- Nothing is committed yet. CI has still never run, because the repo has no remote.

### Open questions for Phase 3 (storage)
1. Should originals and outputs go in two buckets, or one bucket with `originals/` and `outputs/` prefixes? The plan allows either.
2. For the MinIO contract tests, should the test buckets be created automatically by the test setup, or by a one-off init container in Compose?
3. Should `forcePathStyle` and the endpoint be the only differences between R2, S3 and MinIO, or do you already have R2 or S3 credentials you want the contract suite to run against later?

---

## Phase 3 — Storage abstraction

**Completed:** 2026-11-28 · **Plan task:** 3 · **Milestone:** M1 (Skeleton)

### Defaults chosen (the Phase 2 questions were skipped; each is easy to change)
- **Buckets:** two logical buckets set in config, `streaming-originals` and `streaming-outputs`. Both settings may name the same bucket, because keys keep their `originals/` and `outputs/` prefixes.
- **Bucket creation:** a one-shot `minio-init` Compose service creates the dev buckets. The test setup creates separate `streaming-test-*` buckets.
- **Providers:** MinIO only for now. The contract suite runs against R2 or S3 by changing env vars only.

### Delivered

**Port** (`src/common/storage/`)
- `StoragePort` operations:
  - presigned single PUT, constrained to the declared content type and exact length
  - multipart: create, presign part URLs in batches on demand, list the parts storage actually holds, complete, abort (idempotent)
  - head object
  - read as a stream, with an optional byte range
  - write from a stream of any length, bytes, a string or a local file
  - delete one object (idempotent)
  - delete by prefix, in batches
  - list by prefix, page by page
  - `checkHealth()`
- Callers deal in logical buckets and object keys only.
- Errors carry stable codes: `OBJECT_NOT_FOUND`, `MULTIPART_UPLOAD_NOT_FOUND`, `INVALID_STORAGE_REQUEST`.

**Adapter** (`src/lib/storage/`)
- `S3StorageService` uses AWS SDK v3. `@nestjs/storage` was evaluated but has no public multipart API or delete-by-prefix (ADR 011).
- It is bound in a `@Global()` `StorageModule`, imported by both runtimes.
- R2, S3 and MinIO differ only in endpoint, region, credentials and path style.
- Compatibility details, each verified:
  - Checksums are only sent where an API requires them. The SDK default puts `x-amz-checksum-crc32` into presigned URLs.
  - `Content-Type` and `Content-Length` are explicitly signed. By default the S3 presigner leaves `Content-Type` unsigned.
  - URLs are signed with the `Clock` port, so `expiresAt` matches the signature.
- Optional `STORAGE_PRESIGN_ENDPOINT` for browser-facing URLs on a different host.
- Large or unknown-length streams go up as multipart (8 MiB parts, 4 at a time), and a failed upload is aborted.

**Object key layout** (`src/module/asset/domain/object-keys.ts`)
- The only place keys are built, following README §11:
  - originals
  - HLS master and rendition playlists, init segments and segments
  - poster and thumbnails
  - document files
  - image variants
  - per-asset and per-version prefixes
- Every input is validated:
  - asset IDs must be `ast_` + ULID
  - profile versions are positive integers
  - names are lowercase and URL-safe
  - document names go through `safeFileName()`
- No caller can build a key outside its asset's prefix.

**Cache headers at upload**
- Outputs default to `public, max-age=31536000, immutable`.
- Originals default to `private, no-store`.
- Callers can pass an explicit `Cache-Control`.

**Readiness**
- `/health/ready` on both runtimes now checks storage: a HEAD on every configured bucket.

**Config**
- New variables: `STORAGE_ENDPOINT`, `STORAGE_PRESIGN_ENDPOINT`, `STORAGE_REGION`, `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`, `STORAGE_FORCE_PATH_STYLE`, `STORAGE_ORIGINALS_BUCKET`, `STORAGE_OUTPUTS_BUCKET`.
- All are validated at startup: bucket names must follow S3 naming rules, `STORAGE_FORCE_PATH_STYLE` must be a boolean string, and endpoints must be http(s).

**Local and CI**
- `npm run infra:up` starts the stack and then runs `minio-init`. That container sits behind a Compose profile, because `up --wait` exits 1 when a one-shot container finishes, even with code 0.
- CI sets the storage variables and uses `infra:up`.

**Tests**
- `test/storage.contract.int-spec.ts`: 30 provider-neutral contract tests.
  - It runs inside `npm run test:int`, or alone with `npm run test:storage`, which needs no database or Redis.
  - It writes only under a unique per-run prefix and deletes it afterwards.
- Test bucket guard: names must contain `test` and can't be dev buckets.
- `docs/storage-providers.md` covers:
  - the variables for MinIO, R2 and S3
  - bucket provisioning
  - the CORS rule browser uploads need
  - least-privilege permissions
  - how to run the suite against a real provider

### Decisions recorded
- [ADR 011](docs/adr/011-s3-sdk-storage-adapter.md): storage adapter on the AWS SDK v3, not `@nestjs/storage`.
- [ADR 012](docs/adr/012-buckets-key-layout-and-cache-headers.md): two logical buckets, one key layout module, cache headers set at upload.
- [ADR 013](docs/adr/013-storage-contract-tests.md): the contract suite and separate test buckets.

### Verification
- `npm test`: 150 of 150 pass. New ones: 25 key-layout tests (including 10 rejected inputs) and storage config validation.
- `npm run test:storage`: 30 of 30 pass against MinIO. They cover:
  - a presigned PUT accepted with the declared type and size
  - rejection (403) of the wrong size, the wrong type, and an expired URL
  - multipart through presigned part URLs, completed from the stored parts list; completing twice is detectable
  - a part batch signed on demand
  - an idempotent abort
  - immutable vs private cache defaults
  - a 12 MiB unknown-length stream
  - an upload from a file
  - ranged reads
  - listing
  - an idempotent delete
  - deletePrefix leaving the sibling `delX/` untouched
  - 1005 keys deleted across page and batch boundaries
  - refusal of unsafe prefixes and invalid lifetimes
- **Mutation check:** removing the checksum setting fails 2 tests; removing the signed-header list fails 2 tests. The adapter was restored byte for byte.
- `npm run test:int`: 61 of 61 pass. That includes the contract suite and readiness reporting storage up.
- **Real boot:** `/health/ready` answers `storage: up`. With MinIO stopped, it answers `503`, names `storage` as down, and the database and Redis stay up.
- After all the runs, the dev buckets and test buckets hold 0 objects.
- Lint and build are clean. No vendor imports in the domain, application or port code.

### Known gaps
- **Not verified on R2 or S3** (no credentials). In particular:
  - Whether those providers enforce the signed `Content-Length`, and whether they accept the CRC32 checksum that the SDK requires for `DeleteObjects`. MinIO does both.
  - The contract suite is the check to run once credentials exist (`docs/storage-providers.md`).
- Part URLs are not size-constrained. Sizes are verified when the upload is confirmed in Task 6, per the plan.
- CORS and lifecycle rules for R2 and S3 are documented, not automated (lifecycle rules: Task 13).
- Nothing is committed yet. CI has never run, because the repo has no remote.

### Open questions for Phase 4 (internal API and service auth)
1. **Service token:** an HMAC-signed token with a shared secret, or an asymmetric JWT where Main signs with a private key and Streaming only holds the public key? Asymmetric means a leaked Streaming config can't mint tokens.
2. **Token claims:** what issuer and audience values should Main use (e.g. `iss: course-academy-main`, `aud: streaming-service`), and how short a lifetime (suggestion: 5 minutes)?
3. **Idempotency:** how long should stored responses be kept (suggestion: 24 hours)? And should reusing a key with a different body return `422` or `409`?
4. **OpenAPI:** serve the spec at `/internal/v1/openapi.json` behind the same auth, or also export it to a committed file (e.g. `docs/openapi.json`) that Main's team can review in pull requests?
