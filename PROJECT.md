# Project Progress — Course Academy Streaming Service

A running log of what each phase delivered. One phase = one task from
[streaming-service-plan.md](streaming-service-plan.md). Product context is in [README.md](README.md),
and the reasons behind decisions are in [docs/adr/](docs/adr/).

| Phase | Plan task | Status |
|---|---|---|
| 1 | Task 1 — Project foundation and runtime split | Done (2026-11-28) |
| 2 | Task 2 — Domain model, persistence and state machine | Done (2026-11-28) |
| 3 | Task 3 — Storage abstraction | Done (2026-11-28) |
| 4 | Task 4 — Internal API and service-to-service authentication | Done (2026-11-29) |
| 5 | Task 5 — Upload sessions | Done (2026-11-29) |
| 6 | Task 6 — Object events (backup trigger for uploads) | Done (2026-12-01) |
| 7 | Task 7 — Job queue infrastructure | Done (2026-12-01) |
| 8 | Task 8 — Validation and metadata pipeline (all file types) | Done (2026-12-02) |
| 9 | Task 9 — Video transcoding | Done (2026-12-03) |
| 10 | Task 10 — HLS packaging and thumbnails | Done (2026-12-05); video **off in production** until after Task 12 |
| 11 | Task 11 — Outbox and webhooks to Main | Done (2026-12-05); Main must add the token `scope` claim in the same release |
| 12 | Task 12 — Delivery tokens and edge verifier | Done (2026-12-05); the staging check on a real Cloudflare zone is deferred until that environment is set up |
| 13 | Task 13 — References, deletion and storage lifecycle | Done (2026-12-05); GC in **dry run** for the first production week; GC scheduled in Task 14 |
| 14 | Task 14 — Maintenance and reconciliation jobs | Done (2026-12-05); GC and orphan sweep in **dry run** for the first production week |
| 15 | Task 15 — Observability and operations | Done (2026-12-06); Main should send `traceparent` and continue the webhook's trace |
| 16 | Task 16 — End-to-end, failure testing and hardening | Done (2026-12-07); the real-Cloudflare checks are pending (owner: you), and video stays **off in production** until they pass |

**Work needed on Main's side** is tracked in [its own section](#work-needed-on-mains-side) below.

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

---

## Phase 4 — Internal API and service-to-service authentication

**Completed:** 2026-11-29 · **Plan task:** 4 · **Milestone:** M1 (Skeleton) — complete

### Answers that shaped this phase
- **Service token:** an asymmetric JWT. Main signs with Ed25519 (`EdDSA`), and Streaming holds public keys only.
  - The algorithm is pinned in config, and everything else is rejected, including `none`.
  - `kid` is in the token header. Public keys come from config by `kid`, current and previous, so rotation needs no downtime.
  - No JWKS endpoint or network key fetching.
  - The auth check sits behind an interface, so mTLS can be added later.
  - Webhook HMAC (Task 11) stays a separate mechanism with its own secret.
- **Claims (all config values):**
  - `iss = course-academy-main`, `aud = streaming-service`, `sub = main-app`
  - lifetime 5 minutes, with 30 s of clock skew on `exp` and `iat`
  - no `jti` replay tracking
  - Main reuses a token until it nears expiry
- **Idempotency:**
  - retention 24 h (config), with a cleanup job stubbed for Task 14
  - same key with a different request: 422
  - same key while the first request is in progress: 409 with `Retry-After`
  - stores successes and deterministic 4xx, never 5xx
  - replays carry `Idempotent-Replayed: true`
- **OpenAPI:** served behind auth at `/internal/v1/openapi.json`, and committed as `docs/openapi.json`.
  - A CI check fails if the committed file is out of date.
  - Breaking changes need a new API version.

### Delivered

**Service authentication** (`src/module/service-auth/`)
- `ServiceTokenProvider` is an `AuthenticationProvider` registered in `@nestjs/authentication`'s global guard. `@Public()` opens only the health probes.
- Checks, in order:
  1. the `Bearer` format
  2. `alg === EdDSA`, decided before any key lookup
  3. `kid` is present and known
  4. the signature, `iss`, `aud`, `exp`/`iat` with 30 s skew, `maxAge` and required claims, through `JwtVerifier`, with one verifier per `kid`
  5. `sub` matches
  6. `exp − iat` ≤ 300 s
- `401` comes with `WWW-Authenticate: Bearer realm="streaming-internal"` and one of `MISSING_CREDENTIALS`, `SERVICE_TOKEN_EXPIRED` or `SERVICE_TOKEN_INVALID`.
- Public keys are parsed at startup, as base64 SPKI or PEM. Startup fails on a non-Ed25519 key, a private key pasted in by mistake, or half a previous pair.

**Idempotency** (`src/module/reliability/`)
- `@nestjs/idempotency` (first-party), on `POST /internal/v1/uploads` with `@Idempotent({ required: true })`.
- Keys are scoped by the token's `sub`.
- `storeIf` keeps successes and deterministic 4xx. It never keeps 5xx or 408, 409, 425 and 429.
- `PrismaIdempotencyStore`:
  - Taking a lock is one atomic `INSERT … ON CONFLICT DO UPDATE … WHERE expired`. Every other write is a compare-and-set on the owner token.
  - Time comes from the `Clock` port.
  - Keys are stored as SHA-256 hashes over UTF-16 code units; responses as JSON text.
- `PurgeExpiredIdempotencyRecords` (batched) handles retention, with `TODO(Task 14)` to schedule it.
- The Task 2 `IdempotencyRepository` was replaced: its table layout had no owner or lock expiry. Two migrations reshaped `idempotency_records`, and both clear existing rows first.

**Internal API** (`/internal/v1`, global prefix + URI versioning)
- Implemented:
  - `GET /assets/{assetId}`: the technical view. It lists which output kinds exist, never storage keys or URLs.
  - `POST /assets/batch-get`: up to 100 ids, returned in request order with duplicates removed, plus `notFound`.
- In the contract, validated and authenticated, answering `501 NOT_IMPLEMENTED` (`x-implementation-status: planned`):
  - create upload (requires `Idempotency-Key`)
  - sign parts
  - complete hint
  - attach and detach
  - delete (202, `force`)
  - retry
- Controllers live in `AssetHttpModule`, which only `ApiModule` imports. The worker serves no internal routes; a test checks that.

**Cross-cutting HTTP** (`src/common/`)
- One error body for everything: `{ errorCode, message, correlationId, details? }`, from the global `HttpErrorFilter` and `toErrorResponse()`.
  - Domain codes map to status (`ASSET_NOT_FOUND` → 404, …).
  - Unknown errors become a generic 500; the stack is logged.
  - Deliberate 5xx responses are logged as warnings.
- Validation: Zod through a global `StandardSchemaValidationPipe`. Failures are `400 VALIDATION_FAILED` with `details.issues`.
- Correlation ID: middleware accepts a safe `X-Correlation-Id` or generates `req_<ULID>`, and echoes it, on 401s too. `ContextAwareLogger` stamps it on every JSON log line.
- Readiness keeps Terminus's native 503 body, through a filter scoped to the health controller.

**Contract** (`docs/openapi.json`)
- Generated from the Zod schemas, with named components such as `AssetView` and `ErrorResponse`.
- Every operation has a stable `operationId` and the `service-token` security requirement.
- Served at `GET /internal/v1/openapi.json` behind auth, and committed.
- Commands:
  - `npm run openapi:generate` writes the file
  - `npm run openapi:check` fails if the committed file differs (also a CI step)

**Keys and tooling**
- `npm run keys:generate` writes an Ed25519 keypair to `.keys/service-auth/` (git-ignored, mode 0600) and sets the `CURRENT_*` values in `.env`.
  - `--rotate` moves the old current key to previous.
  - `--print-env` prints the values for CI.
- `npm run token:dev` signs a 5-minute token for `curl`.
- Integration tests generate throwaway keys per run, so no key files are needed.
- CI generates one throwaway public key per job.
- Setup and rotation guide: `docs/service-auth.md`.

### Decisions recorded
- [ADR 014](docs/adr/014-service-auth-idempotency-and-api-contract.md): asymmetric service tokens, the claim values, the idempotency rules (422 vs 409, retention, what is stored), and the committed-spec rule.
- [ADR 015](docs/adr/015-internal-http-conventions.md): internal HTTP conventions: routing and versioning, the error body, correlation ID, validation, the readiness body, and the api-only controllers.

### Verification
- `npm test`: 238 of 238 pass, including:
  - 36 service-token tests: valid current and previous keys; expired (and exactly at the 30 s skew edge); `iat` in the future within and beyond the skew; wrong `aud`, `iss` and `sub`; lifetime > 5 min; each required claim missing; RS256, HS256 keyed with the public key, and `none`; unknown or missing `kid`; a known `kid` with a foreign key; a tampered payload
  - key parsing, config rules, error mapping, correlation-ID acceptance, which outcomes count as final, and the purge batches
- `npm run test:int`: 117 of 117 pass, including:
  - **auth over HTTP:** expired, wrong aud/iss/sub, wrong algorithm (×3) and unknown kid are rejected with the right code and header; the previous key is accepted during rotation; health is public; every internal route is protected
  - **idempotency over HTTP:** a replay returns the same status and body with `Idempotent-Replayed: true` and runs the handler once; a different body gets 422; another route gets 422; a concurrent request gets 409 with `Retry-After: 1` and is replayed afterwards; a 400 is stored and replayed; a 500 isn't stored and runs again; a missing or invalid key gets 400; the create-upload stub's key is released; the record is stored in Postgres
  - **store contract:** the full `@nestjs/idempotency/testing` suite passes against PostgreSQL, including the concurrency races (16 callers)
  - **API:** asset view and batch-get; 404/400 shapes; correlation ID echoed or replaced; served spec equal to `docs/openapi.json`; the worker serves no internal routes
- **Mutation checks:** removing the `sub` check or the lifetime cap each fails exactly one targeted test. The provider was restored byte for byte.
- `openapi:check` passes, gives the same result with a different key (the spec doesn't depend on the environment), and exits 1 on a stale file.
- **Production-mode boot** (`NODE_ENV=production`):
  - neither package refuses to start, so no in-memory stores are in use
  - readiness is 200, and the authenticated spec is 200
  - JSON log lines carry the request's `correlationId`
- Lint and build are clean.
- Layering: no framework or vendor imports in `domain/`, and no vendor SDKs in `application/`. Application use cases use Nest's `@Injectable()` only (ADR 015).

### Problems found and fixed during the phase
- The first idempotency migration only worked on an empty table: the test database's leftover rows broke the new primary key. Both idempotency migrations now clear the rows first.
  - The dev database had already applied the first version, while its table was empty. Instead of a destructive `migrate reset`, which Prisma refused without your consent, its recorded checksum was updated to the corrected file. `prisma migrate status` reports up to date, and there is no schema drift.
- The store contract found two store bugs: a long key overflowed the B-tree primary key, and `jsonb` rejected `\u0000`. Keys are now hashed and responses stored as text.
- The global error filter had rewritten the readiness 503 body; health now keeps Terminus's own body.
- Interceptor order: `@nestjs/authentication`'s interceptor had wrapped the idempotency one, which the package warned about. The idempotency module is now imported first.

### Known gaps
- **Idempotency is not transactional with the handler.** A crash after the business write commits but before the idempotency record is completed lets a retry run the handler again. Task 5's create-upload must be safe in that case (ADR 014 §3).
- The purge job isn't scheduled yet (Task 14).
- The planned endpoints' shapes may change until they ship. The breaking-change rule applies once they do.
- No automated breaking-change detection: CI catches any difference from the committed spec, and reviewers judge whether it's breaking.
- Phase 4 isn't committed yet. Phases 1–3 are in `a194fcb` ("Completed to task 3"), pushed to GitHub. The CI result for that push wasn't checked here, because the `gh` CLI isn't installed.

### Open questions for Phase 5 (upload sessions)
1. **Upload policy per asset type:** what are the maximum sizes and allowed MIME types for video, document, image and file? Suggestion: video 20 GB; documents 200 MB (PDF/DOCX/PPTX); images 50 MB (JPEG/PNG/WebP); file 2 GB.
2. **Single vs multipart threshold and part size:** suggestion: single PUT up to 100 MB; above that, multipart with 64 MB parts (≤ 10 000 parts covers 640 GB).
3. **Lifetimes:** upload session TTL (plan: 24 h) and presigned URL lifetime (suggestion: 1 h, re-signed on demand).
4. **Duplicate creates after a crash** (the gap above): should the asset id be derived from the idempotency key, or should `createUpload` look up an existing asset for the same key first?

---

## Phase 5 — Upload sessions

**Completed:** 2026-11-29 · **Plan task:** 5 · **Milestone:** M2 (Uploads work), started

### Answers that shaped this phase
The direct-to-storage pattern: the browser triggers completion, and the server checks it against storage.

- **Policy (config):**
  - video ≤ 20 GB
  - document ≤ 200 MB, PDF / DOCX / PPTX
  - image ≤ 50 MB, JPEG / PNG / WebP
  - file ≤ 2 GB
  - The declared type and size are hints only.
- **Mode (config):** up to 64 MB, one presigned PUT. Above that, multipart with 64 MB parts. Part URLs are signed on demand, in batches. Uploads always go to the provider's own endpoint, never a Cloudflare-proxied domain.
- **Completion:** Main's complete call, which the browser triggers, is required for both modes.
  - Single PUT: HEAD, then the size check.
  - Multipart: ListParts, then CompleteMultipartUpload with storage's own parts list, never the client's.
  - The call is idempotent.
  - The object event (Task 6) is a backup for single PUT only.
  - Nothing ever auto-completes a multipart upload.
- **Lifetimes (config):** the session lives 24 h, and URLs 1 h, re-signed on demand. At expiry: abort the multipart upload, delete any object, set the asset to `expired`, write an outbox event. The sweeper is scheduled in Task 14. A storage lifecycle rule is the second safety net.
- **Crash safety:**
  - Keep ULID asset ids.
  - Store the idempotency key on the session, UNIQUE per caller.
  - The order is: the DB transaction, then storage's CreateMultipartUpload, then the stored response.
  - A retry looks the session up by its key and finishes what's missing.

### Delivered

**Upload use cases** (`src/module/asset/application/uploads/`, wired in `UploadModule`)
- **`CreateUpload`:**
  1. checks the policy for the asset type (content type normalised; `video/*` and `*/*` patterns)
  2. plans the mode
  3. creates the asset (`pending_upload`) and the session in one transaction
  4. for multipart, creates the storage upload and records its id with a compare-and-set
  5. returns the instructions: a presigned PUT (signed `Content-Type` and `Content-Length`), or the part size and count
  - A retry finds the session by `(created_by, idempotency_key)` and finishes step 4 if a crash interrupted it.
  - A different file under the same key answers `422 IDEMPOTENCY_KEY_REUSED`, even after the idempotency record expired.
- **`UploadUrls`:**
  - batches of up to 20 part URLs, deduplicated, within 1…partCount
  - a fresh single PUT
  - Every URL lives 1 h, capped at the session's expiry.
- **`CompleteUpload`:**
  - single PUT: `ConfirmUpload` HEADs the object.
  - multipart: ListParts must show parts 1…partCount at their planned sizes; then CompleteMultipartUpload from that list; then `ConfirmUpload`.
  - A missing part is `409 INCOMPLETE_UPLOAD` with `missingPartNumbers`; a wrong size is `422 UPLOAD_SIZE_MISMATCH`, naming the part. Both change nothing.
  - If storage already completed the upload (a crash before the DB commit), the object is checked instead.
- **`ConfirmUpload`:** the one accepting use case.
  - One transaction: session `completed`, asset `uploaded`, a `ProcessingJob`, asset `queued`, with an outbox event per change.
  - Idempotent. Of two concurrent confirmations, the asset version check lets one commit.
  - `TODO(Task 7)`: enqueue the job after commit.
- **`ExpireUploadSessions`:** open sessions past TTL + 5 min of grace.
  - Storage first: abort **every** multipart upload for the key, orphans included, and delete any object.
  - Then one transaction: session and asset `expired`, plus `asset.expired`.
  - Batched. `TODO(Task 14)`: schedule it.
  - Past the TTL, every session refuses completion and URLs (`409 UPLOAD_EXPIRED`), even before a sweep has run.

**Domain** (`src/module/asset/domain/`, no framework imports)
- `upload-policy.ts`, `upload-plan.ts` (`planUpload`, `expectedPartSize`, `checkStoredParts`)
- `UploadSession` gains:
  - its stored plan
  - the storage upload id
  - the declared file name
  - `createdBy` and `idempotencyKey`
  - `assertOpenAt(now)` and `matches(request)`
- New error codes, with `details` where useful: `UPLOAD_NOT_FOUND`, `UPLOAD_EXPIRED`, `UPLOAD_NOT_OPEN`, `UPLOAD_MODE_MISMATCH`, `INVALID_PART_NUMBER`, `INCOMPLETE_UPLOAD`, `UPLOAD_SIZE_MISMATCH`, `UPLOAD_TOO_LARGE`, `CONTENT_TYPE_NOT_ALLOWED`. `DomainError` can now carry `details`, and the error body exposes them.

**Persistence**
- Migration `20261129170000_upload_session_details` adds to `upload_sessions`:
  - `file_name`, `part_size_bytes`, `part_count`, `storage_upload_id`, `created_by`, `idempotency_key`
  - `UNIQUE (created_by, idempotency_key)`
  - a CHECK constraint: the part layout exists exactly for multipart sessions
- It works on a non-empty table: the columns are added nullable, earlier rows are backfilled with placeholders, and then the columns become `NOT NULL`. This was verified on a scratch database holding old-style single and multipart rows.
- Repository: `findByIdempotencyKey`, `listOpenExpiredBefore`, `recordStorageUploadId` (compare-and-set), and `DuplicateUploadRequestError` on a key conflict.

**Storage:** `StoragePort.abortAllMultipartUploads(location)`, through ListMultipartUploads with an exact-key filter, plus a contract test on MinIO.

**API** (`/internal/v1/uploads`, no longer `planned`)
- `POST /uploads` → 201, using `@IdempotentCreate()`
- `POST /uploads/{id}/parts` → 200
- `POST /uploads/{id}/url` → 200 (new: renews a single PUT)
- `POST /uploads/{id}/complete` → 200. The body is ignored. The response is `{ assetId, uploadId, status, sizeBytes, completedAt }`.
- Each operation documents its own error codes in `docs/openapi.json`. The contract was regenerated.

**`@IdempotentCreate()`** (`src/common/http/`) is `@Idempotent({ required: true })` plus a route-scoped interceptor. The interceptor converts domain errors into the `ApiError` the filter would render, so the idempotency layer stores deterministic domain 4xx and replays them with the same body.

**Config:** 13 `UPLOAD_*` variables in `env.schema.ts` and `.env.example`.
- Sizes take bytes or binary units (`64MiB`); `MB` is refused.
- Startup checks: the part size is 5 MiB – 5 GiB, the threshold is ≤ 5 GiB, every limit fits in 10 000 parts, and URLs live ≤ 7 days.

### Decisions recorded
- [ADR 016](docs/adr/016-upload-sessions.md): upload policy, the upload-mode threshold, the completion flow, expiry, the crash-safety approach, and `@IdempotentCreate()`.
- [ADR 014](docs/adr/014-service-auth-idempotency-and-api-contract.md) amended: the Task 5 gap is resolved, and domain errors are stored.
- **Docs updated to the new flow:**
  - `streaming-service-plan.md`: Task 5; Task 6, now a backup for single PUT only, with no polling confirmation; Task 14, where missed uploads confirms single-PUT objects only and never completes multipart; the M2 outcome.
  - `README.md` (the project context): §4.1 item 2, §5.1, §7.1, §7.3, D3 and §12.
  - `docs/storage-providers.md`: the provider's own endpoint rule, the new ListMultipartUploads permission, and a lifecycle rule per provider (S3, R2, MinIO).
  - `CLAUDE.md`: `@IdempotentCreate()`, the presigned-URL exception, and the `UPLOAD_*` config.

### Verification
- `npm test`: 307 of 307 pass, including:
  - the plan (threshold edge, 20 GiB = 320 parts, part sizes)
  - `checkStoredParts` (missing, size mismatch, extra parts ignored)
  - the policy (patterns, limits, `details`)
  - session rules
  - byte sizes
  - the `UPLOAD_*` config rules
  - error mapping
- `npm run test:int`: 144 of 144 pass, twice in a row. `test/uploads.int-spec.ts` (22 tests) runs over HTTP against MinIO:
  - **single PUT:** a small file is PUT and completed, reaching `queued` (version 3, one job, `asset.uploaded` and `asset.queued`). Complete before the upload: `INCOMPLETE_UPLOAD`, nothing changed. An object of the wrong size in storage: `UPLOAD_SIZE_MISMATCH`. A renewed URL works.
  - **multipart** (3 × 5 MiB parts in tests):
    - a large file reaches `queued` although the complete body carried bogus ETags and sizes; the object's SHA-256 matches
    - part 2 missing: `INCOMPLETE_UPLOAD` with `missingPartNumbers: [2]`; DB and storage untouched; completes once part 2 arrives
    - a short part 2: `UPLOAD_SIZE_MISMATCH`; re-uploading it fixes it
    - part numbers are bounded and batches limited to 20; mode mismatch and 404s are checked
  - **idempotent complete:** a repeated call returns an identical body. Five rounds of three concurrent calls each make one job and two events, every caller getting the same body. A forced interleaving (one asset read delayed) gives the loser the winner's result.
  - **create retries:**
    - the same key is replayed, with no second row
    - after the idempotency record is deleted, the key still finds the same asset and session, and a different file gets `IDEMPOTENCY_KEY_REUSED`
    - **crash between the DB and storage** (CreateMultipartUpload fails once): 500, then a retry with the same key initialises the multipart upload for the same asset
    - two concurrent creates with one key: 201 and `409 IDEMPOTENCY_KEY_IN_USE` with `Retry-After`, and one asset
    - three concurrent `CreateUpload` calls that bypass the idempotency layer: one asset, one session, and exactly one surviving multipart upload
  - **policy:** an image over 50 MiB gets `UPLOAD_TOO_LARGE`; an `.exe` as a document gets `CONTENT_TYPE_NOT_ALLOWED`, which is replayed with `Idempotent-Replayed: true`; `video/*` and `file` accept any type.
  - **expiry** (controlled clock):
    - past the TTL, complete and sign-parts answer `UPLOAD_EXPIRED`; within the grace period the sweep waits
    - after it: multipart aborted (recorded **and** orphan), the uploaded-but-unconfirmed single-PUT object deleted, assets and sessions `expired` with `asset.expired`; a completed session is untouched
    - a second run does nothing
    - URLs never outlive their session
  - Also: repository tests (key uniqueness per caller, compare-and-set, the expiry listing, the CHECK constraint) and a domain 4xx stored and replayed unchanged through the real create endpoint.
- `npm run test:storage`: 31 of 31 pass, including `abortAllMultipartUploads` (exact key only).
- Lint, build, Prettier and `tsc` are clean. `openapi:check` is up to date. `prisma migrate diff` shows no drift.
- Layering: no framework or vendor imports in `domain/`. `application/` imports only `@nestjs/common`, never Prisma, AWS or `ConfigService`.

### Problems found and fixed during the phase
- **A race between concurrent completions.** The final full run failed once. A stress run reproduced it: 3 failures in 25 rounds of 3 concurrent calls.
  - Cause: under READ COMMITTED, the losing call could read the session before the winner committed (`open`) and the asset after (`queued`). It then answered `409 INVALID_STATE_TRANSITION` instead of the result.
  - Fix: read the asset (which carries the version check) before the session, and treat an invalid transition like a version conflict: return the result if the session is now completed. The expiry sweep got the same fix.
  - A deterministic test forces the interleaving by delaying one asset read. It fails on the old code (200 + 409) and passes on the new; a 5-round test with 3 concurrent callers is kept too. After the fix, the stress run passed 50 rounds.
- **Domain 4xx weren't stored by idempotency.** The package only reads statuses from `HttpException`s, and domain errors became HTTP statuses only in the global filter. Fixed with `@IdempotentCreate()`, as above. The upload policy test caught it.
- **`prisma migrate dev --create-only`** (non-interactive) wrote an **empty** migration and recorded it as applied in the dev database. The bogus record and folder were removed, and the SQL was generated with `prisma migrate diff`. The schema had not changed and `upload_sessions` was empty, so no data was involved.
- **A literal NUL byte** was in a Task 4 comment in `schema.prisma`, which made editing tools treat it as binary. It was replaced with the text "U+0000".

### Known gaps
- **The 100 MB vs 64 MB threshold.** Your answer says single PUT up to 64 MB; the doc instruction says "single PUT up to 100 MB". The code, ADR and plan use 64 MiB (`UPLOAD_MULTIPART_THRESHOLD`). Changing it is one config value.
- **Jobs aren't enqueued yet.** `queued` assets have a `ProcessingJob` row but no queue message until Task 7.
- **The sweeper isn't scheduled yet.** `ExpireUploadSessions` runs only when called (Task 14). Only the api imports `UploadModule` (through `AssetHttpModule`); Tasks 6 and 14 add it to the worker.
- **Part URLs don't sign `Content-Length`.** A client can upload a part of any size. The size is enforced at completion through ListParts, so this costs storage but never correctness. Signing each part's exact size is a possible hardening.
- **Replayed URLs may be expired.** A replayed create response carries its original URL, which may have expired. Main renews it with `…/url` or `…/parts`.
- **Retries re-sign single PUTs.** A retry that re-runs the handler (after a crash, or once the 24 h idempotency record expired) returns a newly signed single-PUT URL. Same asset, session and expiry.
- **Video types are a guess.** The allowed video types default to `video/*`; your answer didn't list types for video.
- **Not committed, CI not run.** Phases 4 and 5 weren't committed at the time; they were committed afterwards as `5b3f825` ("Task 5").

### Open questions for Phase 6 (object events, now the backup trigger for single PUT)
1. **Event source locally:** MinIO bucket notifications (webhook or AMQP into the worker), or only the Cloudflare Queue adapter, tested with a fake source?
2. **Cloudflare Queue pull:** batch size, visibility timeout, and retry and dead-letter settings for the consumer. Should these be config values?
3. **Multipart events:** should an "object created" event for a completed multipart object (our own CompleteMultipartUpload) be ignored, or confirm idempotently like a single PUT? Suggestion: confirm idempotently. It's harmless, and it covers a crash between storage completion and the DB commit.
4. **Inbox retention:** how long to keep `InboxMessage` rows for dedupe. Suggestion: 7 days, purged in Task 14.

---

## Phase 6 — Object events (backup trigger for uploads)

**Completed:** 2026-12-01 · **Plan task:** 6 · **Milestone:** M2 (Uploads work), in progress

### Answers that shaped this phase
- **No MinIO notification adapter.** Sources:
  - `none` (default; the complete call is the primary trigger)
  - `cloudflare-queue` (HTTP pull)
  - an in-memory fake for tests
- **Tests:**
  - (a) the fake source with the real use case
  - (b) the Cloudflare adapter with mocked HTTP
  - (c) an opt-in live test against R2 and a queue, skipped without credentials
- **Infra to document:**
  - an object-create rule on the `originals/` prefix only
  - a Queues token
  - max retries 5, and a DLQ with no automatic consumer
- **Consumer (config):** batch 10, visibility timeout 60 s, 5 s poll interval when the queue isn't full, an immediate re-poll after a full batch, and an on/off switch. Worker only.
- **Handling:**
  - success → ack after the DB commit
  - transient → no ack
  - unknown key → ack + warn
  - already confirmed → ack
  - malformed → ack + error
- **Multipart events** confirm idempotently.
- **Inbox retention:** 7 days (config). It must be longer than the queue's message retention, checked at startup.

### Delivered

**Port and adapters**
- `ObjectEventSource` port (`src/common/object-events/`):
  - `receive(max)` returns leased messages: `event` (`object-created` or `other`, with key, size, ETag and time) or `malformed`
  - `acknowledge(receipts)`
  - `ObjectEventSourceError` for transient failures
- `ObjectEventsModule` (`src/lib/object-events/`, global, worker only) picks the adapter by `OBJECT_EVENTS_SOURCE`.
  - `NoObjectEventSource`
  - `CloudflareQueueObjectEventSource`:
    - `POST …/messages/pull` (`batch_size`, `visibility_timeout_ms`) and `POST …/messages/ack` (`acks[].lease_id`), with a Bearer token and a 10 s timeout
    - Bodies are decoded per `CF-Content-Type` (base64 for json and bytes, plain for text) and validated as R2 notifications.
    - `PutObject`, `CopyObject` and `CompleteMultipartUpload` count as object-created.
    - Every HTTP, API or shape failure is an `ObjectEventSourceError`.
- The formats were checked against the current Cloudflare docs: the pull and ack API references, the R2 event notification format, and the wrangler commands.

**Handling and consumption** (`src/module/asset/`)
- **`HandleObjectEvent`** (application):
  1. Malformed or non-create messages become outcomes.
  2. The inbox is checked: a processed message is a duplicate. Otherwise the message is recorded.
  3. The session is found by object key. Then: no session → `not_an_upload`; a completed session → `already_confirmed`; otherwise `ConfirmUpload` (both modes) → `confirmed`.
  4. A `DomainError` → `refused`. Anything else is rethrown (transient).
  5. The message is marked processed only after an outcome.
- **`ObjectEventConsumer`** (interfaces; `AssetEventsModule`, imported by `WorkerModule` only):
  - The poll loop acknowledges handled messages after the batch, so every ack follows its commit. Each outcome is logged at the agreed level.
  - A full batch re-polls at once; otherwise it waits the poll interval, which shutdown interrupts. A failed poll is logged and retried.
  - It starts only when the source isn't `none` and `OBJECT_EVENTS_CONSUMER_ENABLED` is on.
- The worker now also has `UploadModule`, through `AssetEventsModule`.

**Inbox** (`src/module/reliability/`)
- `InboxRepository.wasProcessed`.
- `PurgeExpiredInboxMessages` deletes by `received_at` in batches, with `TODO(Task 14)` to schedule it.
- Migration `20261201120000_inbox_received_at_index`.

**Config:** `OBJECT_EVENTS_*`, `CLOUDFLARE_*` and `INBOX_RETENTION_DAYS`.
- The Cloudflare id, queue and token are required for `cloudflare-queue`.
- The batch size must be 1–100, and the visibility timeout at most 12 h.
- With `cloudflare-queue`, the service refuses to start unless the inbox retention is longer than `CLOUDFLARE_QUEUE_MESSAGE_RETENTION_SECONDS`, which mirrors the queue's setting (default 4 days).

**Tooling:** `npm run test:r2-events`, with its own config (`vitest.config.r2-events.ts`), skipped unless the `E2E_*` credentials are set.

### Decisions recorded
- [ADR 017](docs/adr/017-object-events-backup-trigger.md): sources, message handling, the worker-only consumer, queue config and the inbox rules.
- [docs/object-events.md](docs/object-events.md): the Cloudflare setup (queues, retention, HTTP pull consumer with retries and DLQ, the notification rule on `originals/`, the token), the config reference, and the live test.
- Plan Task 6 and the swap map, README §7.3 and §10, `docs/storage-providers.md`, `.env.example` and `CLAUDE.md` (`*EventsModule`s are worker only; `test:r2-events`) are updated.

### Verification
- `npm test`: 333 of 333 pass, including:
  - 15 Cloudflare adapter tests against a local fake of the HTTP API:
    - the exact pull and ack requests (path, Bearer token, `batch_size`, `visibility_timeout_ms`, `acks[].lease_id`)
    - R2 `PutObject`, `CompleteMultipartUpload`, `CopyObject` and `DeleteObject` bodies, base64 and text
    - malformed bodies, with their receipts kept
    - redelivery with `attempts` counted
    - nothing sent for an empty ack
    - 403 with API errors, `success: false` on a 200, a 502 HTML page, an unexpected shape, an unreachable API, missing credentials
  - the config rules
- `npm run test:int`: 161 of 161 pass, including 15 object-event tests on the real worker module (fake source, PostgreSQL, MinIO):
  - a single PUT confirmed from its event alone (`queued`, one job, two events, inbox processed)
  - **the ack happens after the commit:** the asset is already `queued` when `acknowledge` runs
  - a redelivered message → duplicate; a second notification → already confirmed; one job
  - the complete call first, then the event → acked, nothing changes
  - unknown keys → acked + warn; malformed → acked + error; `DeleteObject` → acked, ignored; a size mismatch → acked + warn (`UPLOAD_SIZE_MISMATCH`), asset untouched
  - **transient failure** (storage down once): not acked, inbox unprocessed; redelivered → confirmed
  - **retry limit:** a message failing every time reaches the dead-letter list after 5 attempts
  - a **multipart object completed in storage, with the DB commit lost** → the event confirms it
  - **loop:** a full batch re-polls at once, a partial one waits, `stop()` returns within 1 s despite a 10 s interval; a failed poll is logged and polling continues
  - the default source `none` doesn't start the consumer; `ApiModule` has neither the consumer nor the source
  - plus `wasProcessed` and the inbox purge (only rows older than 7 days are deleted, in batches)
- `npm run test:storage`: 31 of 31 pass.
- `npm run test:r2-events`: skipped (no credentials). It has **not run** against Cloudflare yet.
- Lint (0 warnings), build, Prettier, `tsc`, `openapi:check` and the migration drift check are clean.
- The compiled worker boots: readiness 200, and "Object event consumer is off (source: none)".

### Known gaps
- **Not run against real Cloudflare.** The live test needs your dev bucket, queue and token. Until then the R2 message format rests on the docs: the key's encoding (raw or URL-encoded) isn't documented, and our keys need neither.
- **The DLQ isn't watched by the app.** Its backlog needs an alert (the Cloudflare dashboard now; app metrics in Task 15).
- **Pull consumers and the DLQ:** Cloudflare's pull-consumer page doesn't mention it, while the consumer API and `wrangler` support it. Confirm once that a message failing 5 times lands in the DLQ.
- **Two settings to keep in sync:** `CLOUDFLARE_QUEUE_MESSAGE_RETENTION_SECONDS` mirrors the queue's retention; the app doesn't read the queue's real setting.
- **Not scheduled yet:** the inbox purge (Task 14).
- **Jobs still aren't enqueued** after confirmation (Task 7).
- **The bucket isn't checked:** events are matched by object key only. The notification rule is on the originals bucket, and only upload sessions own `originals/` keys.

### Open questions for Phase 7 (job queue infrastructure)
1. **Retry policy per queue:** max attempts, backoff base and cap with jitter, and a hard timeout per job. Suggestion:
   - video: 3 attempts, 2 h timeout
   - document and image: 5 attempts, 10 min
   - maintenance: 3 attempts, 15 min
   - backoff 30 s doubling to at most 30 min, ±20 % jitter
2. **Concurrency per worker:** suggestion video 1, document 4, image 4, maintenance 1. Webhooks come in Task 11.
3. **Enqueue after commit:** enqueue directly after `ConfirmUpload` commits (simple; a lost enqueue is caught by the Task 14 reconciler), or relay from the outbox's `asset.queued` events?
4. **Job ids:** use the `ProcessingJob` row id (`job_…`) as the BullMQ job id, making the attempt group one processing job? A later admin retry would create a new `ProcessingJob`.
5. **Retention in Redis:** how long to keep completed and failed jobs (suggestion: completed 1 day, failed 14 days), and Redis persistence (AOF) in production?
6. **Before pipelines exist (Task 8):** may Task 7 ship a placeholder handler per pipeline (moves the asset to `processing`, then fails or succeeds on demand in tests), so the retry and final-failure paths can be proven end to end?

## Phase 7 — Job queue infrastructure

**Completed:** 2026-12-01 · **Plan task:** 7 · **Milestone:** M2 (Uploads work), complete

### Answers that shaped this phase
- **Retries and timeouts per queue (config):**
  - video: 3 attempts, 2 h
  - document and image: 5 attempts, 10 min
  - maintenance: 3 attempts, 15 min
  - webhooks: their own policy in Task 11
  - backoff 30 s doubling to at most 30 min, ±20 % jitter
- **The timeout must stop the work** (kill the child process), not only mark the job failed. Check whether BullMQ supports timeouts natively; otherwise implement them in the handler wrapper.
- **Concurrency per worker (config):** video 1 (scale by adding workers), document 4, image 4, maintenance 1.
- **Enqueue directly after `ConfirmUpload` commits**, not through the outbox. The reconciler (Task 14) recovers a lost enqueue. The outbox stays for events to Main.
- **Job id = `ProcessingJob` id.**
  - A duplicate enqueue is a no-op.
  - An admin retry creates a new row.
  - The reconciler decides from the DB, not Redis.
- **Redis:**
  - completed jobs kept 1 day, failed 14 days (config)
  - production: AOF with `appendfsync everysec`, and `maxmemory-policy noeviction`, both documented
  - a startup warning when the policy isn't `noeviction`
  - AOF in Compose too
- **Test-only handlers** (succeed, fail N times, always fail, hang until timeout) prove the behaviour. Production registers none: until Task 8, real jobs wait in the queue.

### Delivered

**Port and adapter**
- Ports in `src/common/jobs/`:
  - `JobQueue.enqueue` (both runtimes)
  - `JobWorkers.consume` (worker only)
  - `JobConsumer` (`run` with an `AbortSignal`, `failed`, `released`)
  - errors `JobTimeoutError` (`PROCESSING_TIMEOUT`) and `JobInterruptedError` (`PROCESSING_INTERRUPTED`)
- `retryDelayMs`: exponential, capped, ±jitter, never above the cap.
- `runAbortable`: the timeout. The work's signal aborts at the timeout or on shutdown; the wrapper waits `JOB_ABORT_GRACE` for the work to stop, then gives up and logs it.
- **BullMQ 6.7.10** (`src/lib/jobs/`, global `JobsModule`, both runtimes). Checked in its source: **it has no job timeout**, only a cancellation signal for processors, so the wrapper above provides one.
  - Producer: the job id is the `ProcessingJob` id, attempts and the backoff type are set per job, and an enqueue fails after `JOB_ENQUEUE_TIMEOUT` (5 s) when Redis can't be reached. BullMQ itself waits for a first connection forever.
  - Workers, one per consumed queue, at the queue's concurrency:
    - the custom backoff
    - lock and stalled check (dead workers' jobs are taken over)
    - retention of finished jobs
  - Every attempt runs inside the timeout wrapper.
  - **Failures are reported to the consumer before BullMQ records them** (database first). The `failed` event is only a backstop.
  - **Stall limit:** a job interrupted more than `JOB_MAX_STALLED_COUNT` times is failed by our own check, database first; BullMQ's limit sits one higher.
  - **Shutdown:** running jobs get `JOB_SHUTDOWN_GRACE`. Then they are aborted and moved back to `wait` without using an attempt.
- `RedisMemoryPolicyCheck`: both runtimes warn at startup when `maxmemory-policy` isn't `noeviction`. It reads `INFO memory`, works on managed Redis, and waits for the connection.

**Processing** (`src/module/asset/`)
- **Domain:** `ProcessingJob` gains `retryLater` (back to `queued` with the attempt's errorCode) and `release`. `succeeded` and `failed` are now final: an admin retry is a new row. `fail` is also allowed from `queued`.
- **Queues:** `PIPELINE_QUEUES` maps video, document and image to their own queues; generic files run on `document`.
- **Use cases:**
  - `EnqueueProcessing` (`ProcessingModule`, both runtimes): enqueues the asset's latest job only if it is `queued` in the DB.
  - `RunProcessingJob`:
    1. In one transaction: start the job, and move the asset to `processing` on the first attempt.
    2. Run the handler.
    3. Mark the job `succeeded`. The handler, not this, sets `ready` (Task 8).
    - It skips finished or deleted jobs, and fails a job whose asset changed meanwhile with `ASSET_NOT_PROCESSABLE`.
  - `RecordProcessingFailure`: a failed attempt leaves the job `queued` with its errorCode. The last one sets the job and the asset to `failed`, with the outbox event `asset.processing.failed`. The errorCode is the `DomainError`'s code, else `PROCESSING_FAILED`.
  - `ReleaseProcessingJob`: on shutdown hand-back, the job is `queued` again.
- **`ProcessingJobConsumer`** (`AssetJobsModule`, worker only):
  - It consumes a queue only when every pipeline routed to it has a handler. **Production registers none**, so jobs wait.
  - It logs each failed attempt (warn) and each final failure (error).
  - It stops in `onModuleDestroy`, before Prisma disconnects.
- **`ConfirmUpload` enqueues after its commit,** and every repeated call ensures the job is enqueued. A failed enqueue fails the call, so Main's retry, or the redelivered object event, repairs it.
- **Fix from Phase 6:** the object-event consumer also stops in `onModuleDestroy`. It stopped in `onApplicationShutdown`, which Nest runs after Prisma has disconnected.

**Config:** `JOB_*`, with a duration parser (`30s`, `2h`; a unit is required).
- Per queue: attempts, timeout and concurrency.
- Backoff: base, max and jitter, with base ≤ max checked.
- Retention, lock, stalled interval, stall limit, abort and shutdown graces, enqueue timeout, prefix, and the consumers switch.

**Infra and tests**
- **Compose Redis:** `--appendonly yes --appendfsync everysec --maxmemory-policy noeviction`.
- **Integration tests use a separate Redis database** (`TEST_REDIS_URL`, default `REDIS_URL` with database 15; the dev database is refused) and the prefix `streaming-test`, cleared at start and between tests.
- **The killed-worker test compiles a small harness** (`test/support/job-worker-process.ts`) with `tsc` into `node_modules/.cache/` and runs it as a real separate process.

### Decisions recorded
- [ADR 018](docs/adr/018-job-queue.md): the ports and BullMQ, job ids, enqueue after commit, the retry policy, timeouts that stop the work, dead workers and the stall limit, failures recorded database first, the runner, shutdown hand-back, and Redis settings.
- [docs/job-queue.md](docs/job-queue.md): the Redis settings per environment (self-hosted and managed), the config reference, the orchestrator grace period (above `JOB_SHUTDOWN_GRACE + JOB_ABORT_GRACE`, 50 s by default), and how to inspect jobs.
- Also updated:
  - plan Task 7: the new job id scheme replaces `{assetId}:{pipeline}:{attempt-group}`
  - plan Task 9: rendition job ids, and a duration-based timeout
  - plan Task 14: the reconciler decides from the DB
  - README §12, `.env.example`
  - `CLAUDE.md`: `*JobsModule`s are worker only, handlers pass on their signal, and the test Redis

### Verification
- `npm test`: 391 of 391 pass. New:
  - the backoff
  - `runAbortable`, including a real child process killed at the timeout
  - the duration parser and `JOB_*` config
  - the `ProcessingJob` transitions
  - the queue mapping and errorCodes
  - the Redis policy check (quiet for `noeviction`, warns otherwise, survives `NOPERM`, waits for the connection)
- `npm run test:int`: 177 of 177 pass, including 16 job-queue tests on the real worker module (BullMQ, Redis, PostgreSQL, MinIO, test-only handlers):
  - **Enqueueing:**
    - confirming an upload enqueues one BullMQ job under the `ProcessingJob` id
    - a repeated complete call, or a direct duplicate add, changes nothing, and the job runs once
    - a failed enqueue fails the complete call, while the DB stays `queued`; the retry enqueues
    - an unreachable Redis fails the enqueue within the timeout
  - **Running:**
    - success: the asset is `processing`, the job `succeeded`, one outbox event
    - generic files run on the document queue
    - **retries with backoff:** fail twice, then succeed on attempt 3, with measured gaps of at least 160 ms and 320 ms
    - **final failure:** the asset is `failed` with `TEST_BROKEN` and the outbox event `asset.processing.failed`. **The DB was updated while BullMQ still held the job active.** The failed job is kept with its reason.
    - an error without a code → `PROCESSING_FAILED`
    - **timeout:** two attempts, each child process killed, then `PROCESSING_TIMEOUT`
    - **stall limit** → `PROCESSING_INTERRUPTED`, the handler never runs
    - an asset changed while its job waited → `ASSET_NOT_PROCESSABLE`, asset untouched
    - **shutdown:** a running job is aborted within 3 s and handed back (`wait`, 0 attempts made); it later runs as attempt 1 again
  - **A worker killed mid-job:** a real separate worker process takes the job and is killed with SIGKILL. Another worker takes the job over once the lock expires: same attempt number, `stalledCounter` 1, `succeeded`.
  - **Production wiring:** no handlers, so no queue is consumed; the api has no consumer.
- `npm run test:storage`: 31 of 31 pass. `npm run test:r2-events`: skipped (no credentials).
- Lint (0 warnings), Prettier, `tsc`, build and `openapi:check` are clean. No schema change in this phase.
- **Both compiled runtimes boot** (readiness 200). The worker logs that each processing queue waits for its handler. There's no eviction warning, since the Compose Redis is `noeviction`.

### Known gaps
- **Nothing processes jobs yet.** Pipeline handlers come in Task 8. Until then, jobs from uploads (dev included) wait in Redis.
- **The reconciler isn't built yet** (Task 14). Until then, a crash between the commit and the enqueue leaves a `queued` job with nothing in Redis. Only a repeated complete call repairs it.
- **When recording a final failure fails** (DB down), BullMQ still fails the job, and the `failed` event retries the recording once. If that fails too, the DB keeps the job `running` or `queued` while Redis has it failed under the same id. Task 14 must handle that from the DB, with a new job row.
- **A handler that ignores its abort signal** keeps running after `JOB_ABORT_GRACE`. This is logged at error. In theory it could then mark a retried job `succeeded`. Handlers must pass the signal on (`CLAUDE.md`).
- **No way to mark a failure as not worth retrying.** A disguised file (Task 8) would be retried 5 times. Add this in Task 8.
- **Two attempt counts that differ:** `ProcessingJob.attempts` counts every start, including runs a dead worker interrupted; BullMQ's `attemptsMade` counts failures.
- **Pruning of finished jobs is best-effort:** BullMQ prunes only when another job finishes.
- **Nest's config module writes parsed values back to `process.env`** (durations in ms, without a unit). Anything that spawns the app from inside it must not pass those on; the killed-worker test strips them.
- **No queue metrics or alerts** (depth, age, failures): Task 15.

### Open questions for Phase 8 (validation and metadata pipeline)
1. **Failures not worth retrying:** should a disguised file (`UNSUPPORTED_FILE_TYPE`), a size mismatch, or a type not allowed fail on the **first** attempt instead of using all 5? I'd add a "permanent" flag on such domain errors, which the adapter maps to BullMQ's unrecoverable error.
2. **Detecting the real type:** use the `file-type` package (magic bytes, maintained, MIT), or our own small signature table? DOCX and PPTX are ZIP files, so telling them apart from any ZIP means reading `[Content_Types].xml` inside it.
3. **Declared vs detected type:** when the bytes are, say, a PNG but the upload declared JPEG, should the asset fail with a new code such as `CONTENT_TYPE_MISMATCH`, or pass whenever the detected type is allowed for the asset type?
4. **Metadata:**
   - PDF page count, and DOCX/PPTX page or slide counts from `docProps/app.xml`: worth it now, or skip?
   - Image dimensions from the header only (e.g. `image-size`, no full download)?
5. **Image variants** (behind a feature flag):
   - On or off by default?
   - Which widths and format (e.g. 320/640/1280 WebP)?
   - May I add `sharp` (a native dependency) to the worker?
6. **Generic files:** after the size and type checks, `ready` with the original as their only output? Any types to refuse outright (executables, archives)?
7. **ffprobe for video metadata** (through `TranscoderPort`): bundle a binary (`ffmpeg-static`/`ffprobe-static`), or require FFmpeg on the worker image and on `PATH` locally (and in CI)?

## Phase 8 — Validation and metadata pipeline (all file types)

**Completed:** 2026-12-02 · **Plan task:** 8 · **Milestone:** M3 (Media ready), started

### Answers that shaped this phase
- **Permanent failures** fail on the first attempt, through BullMQ's unrecoverable error behind our port. The permanent codes:
  - `UNSUPPORTED_FILE_TYPE`, `TYPE_NOT_ALLOWED`
  - `SIZE_MISMATCH`, `FILE_TOO_LARGE`
  - `CORRUPT_FILE`, `MACRO_ENABLED_DOCUMENT`, `IMAGE_DIMENSIONS_TOO_LARGE`

  Storage or DB errors, timeouts and anything unknown are transient.
- **Type detection:**
  - `file-type` behind a `FileTypeDetector` port
  - reject macro-enabled Office files
  - ZIPs by their central directory only, never extracted
  - read only the bytes needed
- **The real type is the truth:**
  - saved as `detectedContentType` and used for delivery
  - a different but allowed type passes, with an info log
  - `TYPE_NOT_ALLOWED` otherwise; no `CONTENT_TYPE_MISMATCH`
- **Metadata:**
  - no page or slide counts yet
  - image dimensions from the header only, with a 50 MP limit
  - ffprobe for video, then the hand-off to Task 9
- **Image variants:**
  - a flag, off by default
  - widths 320/640/1280, WebP, never upscaled
  - auto-rotated, all metadata stripped
  - `sharp` behind an `ImageProcessor` port, only for variants
- **Generic files:**
  - an allowlist: ZIP, CSV, TXT, XLSX, JSON
  - ZIPs stored as they are
  - `ready` with the original as the only output
  - a hook for a future virus scanner
- **FFmpeg:**
  - installed, not bundled
  - pinned in the worker image, installed in CI, documented for local dev
  - paths from config
  - the worker is not ready without ffprobe

### Delivered

**Permanent failures** (`src/common/jobs/`, the BullMQ adapter)
- An error declares `readonly permanent = true` (optional on `DomainError`). `isPermanentFailure()` reads it.
- The adapter reports such a failure as final, then throws BullMQ's `UnrecoverableError`.
- The consumer logs it at warn ("rejected the file"), not error.

**Storage:** `StoragePort` gains two methods, with 3 new contract tests:
- `copyObject`: inside storage, across buckets, with its own type and caching; at most 5 GiB
- `presignGet`: internal, for ffprobe

**Media ports and adapters**
- Ports (`src/common/media/`): `FileTypeDetector`, `ImageProcessor`, `TranscoderPort` (probe only, for now) and `ContentScanner`.
- `MediaModule` (`src/lib/media/`, worker only):
  - **`FileTypeLibraryDetector`:**
    - `file-type` 22 on the head (64 KiB)
    - **our own ZIP central-directory reader**: the end record, ZIP64, the directory, with size and entry limits, never decompressing
    - Office type and macros (`vbaProject.bin`) from entry names; JAR told apart from plain ZIP
    - text (UTF-8, or UTF-16 with a byte-order mark), the declared type picking CSV, JSON or plain text
  - **`SharpImageProcessor`:** `image-size` for header dimensions; `sharp` for WebP variants (auto-oriented, metadata stripped, no upscale, pixel limit).
  - **`NoContentScanner`:** the scan hook, accepting everything.
- **`FfmpegModule`** (`src/lib/ffmpeg/`, worker only): `FfmpegTranscoder`.
  - ffprobe as a child process with the job's abort signal, reading through a presigned GET.
  - Unreadable media becomes `MediaUnreadableError`.
  - It checks `ffprobe -version` at startup.
  - The worker's readiness gains an `ffprobe` check (`TranscoderHealthIndicator`).

**Pipelines** (`src/module/asset/application/processing/`)
- **`PipelineRunner`:** steps in order. It skips checkpointed steps; each step's DB changes and its checkpoint commit in one transaction, on a freshly loaded asset.
- **Steps:**
  - **`validation`:** size against the upload and the limit, the real type, macros, the allowlist. It records `detectedContentType` and `sizeBytes`.
  - **`metadata_extraction`:** image dimensions from the header, with the pixel limit; video ffprobe facts.
  - **`content_scan`:** files only.
  - **`image_variants`:** behind the flag.
  - **`publishing`:** a server-side copy to `outputs/{id}/file/{name}` or `outputs/{id}/images/original.{ext}`, with the real type. The download name's extension follows the real type.
  - **`finalizing`:** the asset becomes `ready`, with `asset.processing.completed`.
- **`ProcessingPipelines`** defines document, image, file and video. **Production registers document, image and file;** video waits for Task 9.

**Domain and data**
- **The asset:** `Asset.detectedContentType`, plus `recordDetectedContentType` and `recordMetadata` (no version bump, no event).
- **Errors:** seven permanent validation errors.
- **Output kinds:** `file` and `image_original`.
- **Migration** `20261202120000_detected_content_type_and_output_kinds` (additive).
- **API:** `detectedContentType` on the asset view, and the new output kinds; `docs/openapi.json` regenerated (additive).

**Config:**
- **New:** `VALIDATION_*`, `IMAGE_*`, `FFMPEG_PATH`, `FFPROBE_PATH`.
- **`UPLOAD_FILE_CONTENT_TYPES`** is now the allowlist, enforced at upload creation as well.
- **Document, image and file size limits** are capped at 5 GiB (one CopyObject).

**Infra**
- `Dockerfile`: targets `api` and `worker`. The worker gets FFmpeg 9.1 from `mwader/static-ffmpeg`, pinned by digest.
- CI installs the same binaries.
- `.dockerignore` keeps `.env` and `.keys` out of images.
- FFmpeg 9.1 is now installed on this machine (`winget`).

**Tests:** integration tests run with job consumers off by default (`JOB_CONSUMERS_ENABLED=false`); suites that process start them.
- `test/support/zip-builder.ts`: ZIP, OOXML, macro and zip-bomb fixtures.
- `test/support/worker-process.ts`: compiles and spawns a real worker process, in a `hang` or `hang-on-publish` mode.

### Decisions recorded
- [ADR 019](docs/adr/019-validation-and-metadata-pipelines.md): permanent vs transient, steps and checkpoints, detection (with why ZIPs use our own reader), declared vs real type, metadata, server-side publishing, variants, generic files, FFmpeg.
- [docs/processing.md](docs/processing.md): the FFmpeg installs (image, CI, local), the pipelines, the config reference, the error codes, the logs.
- Also updated: plan Task 8, README §12 (disguised and mislabeled files), `CLAUDE.md` (FFmpeg, ranged reads, the permanent flag), `.env.example`.

### Verification
- `npm test`: **477 of 477** pass. New:
  - **ZIP directory reader:** entries, a comment that looks like a signature, ZIP64, empty, limits, truncated and damaged archives, **a 256 MiB zip bomb read with a few KiB**
  - **text sniffing:** UTF-8, UTF-16, BOM, cut characters, NUL and control characters
  - **detector, with real `file-type`:**
    - PDF, PNG/JPEG whatever was declared, an executable
    - DOCX/PPTX/XLSX, macro DOCX/PPTX, plain ZIP vs JAR
    - text formats, unknown bytes, a damaged ZIP
    - only the head read
  - **sharp adapter:** header sizes, orientation, resize, no upscale, EXIF stripped, pixel limit
  - **ffprobe parser**
  - **the rest:** the permanent marker, extensions per type, new asset methods, config
- `npm run test:int`: **207 of 207** pass. New:
  - **25 pipeline tests** (real uploads to MinIO, the real worker with production pipelines plus video, BullMQ, FFmpeg 9.1):
    - **documents:** PDF, DOCX and PPTX reach `ready`, published at `outputs/{id}/file/{name}` as the real type with immutable caching. A "notes.pdf" that is a DOCX is served as "notes.docx".
    - **first-attempt rejections** (job attempts 1, BullMQ attemptsMade 1, warn not error):
      - **renamed `.exe` declared as PDF** → `TYPE_NOT_ALLOWED`
      - unknown bytes → `UNSUPPORTED_FILE_TYPE`
      - **macro DOCX** → `MACRO_ENABLED_DOCUMENT`
      - a ZIP declared as DOCX → `TYPE_NOT_ALLOWED`
      - damaged DOCX → `CORRUPT_FILE`
      - **10 000 × 10 000 PNG header** → `IMAGE_DIMENSIONS_TOO_LARGE`
      - object replaced after the upload → `SIZE_MISMATCH`
    - **images:**
      - **a PNG declared as JPEG** → `ready`, `detectedContentType: image/png`, 800×600, `original.png`, no variants by default
      - variants on: only 320 wide (640 and 1280 would upscale); a 1000×600 JPEG with EXIF orientation 6 becomes 600×1000 and the variant 320×533; WebP, no EXIF
    - **files:**
      - ZIP, CSV, TXT, XLSX and JSON reach `ready`
      - an executable declared as ZIP → `TYPE_NOT_ALLOWED`
      - **a ~1 GiB zip bomb (1 MiB file)** → `ready`, every storage read ranged, **under 200 KiB read** in total, heap growth under 100 MiB, published by a copy inside storage
    - **retries and checkpoints:**
      - a storage error during validation is retried → `ready` on attempt 2
      - a failure in `publishing` resumes there (validation ran once)
      - **a real worker process killed while publishing**: another worker resumes at `publishing`, and validation isn't repeated
    - **video:** a generated H.264/AAC MP4 probed through a presigned GET (320×240, about 2 s, 25 fps); a damaged MP4 → `CORRUPT_FILE` on the first attempt
  - **health:** the worker reports `ffprobe: up`; the api has no ffprobe check; a missing ffprobe → 503 `ffprobe: down`
  - **an upload refusal:** a `file` upload declared as an executable is refused at creation
- `npm run test:storage`: 34 of 34 pass, including `copyObject` (cross-bucket, replaced type and caching, idempotent, missing source) and `presignGet` (whole and ranged reads).
- Lint (0 warnings), Prettier, `tsc`, build and `openapi:check` are clean. The migration applies, with no drift.
- **The worker image builds** (`docker build --target worker .`, 1.43 GB): ffprobe 9.1 inside, running as `node`, and `sharp` and `file-type` load. Run against the local stack, it answers readiness 200 with `ffprobe: up`.

### Known gaps
- **Video isn't processed in production yet.** Its pipeline stops after metadata until Task 9 adds transcoding, so the video queue isn't consumed.
- **Archives are only examined as far as their directory.** A zip bomb is stored and served as uploaded; whoever extracts it bears the cost.
- **No virus scanning:** `content_scan` is a hook with a no-op scanner.
- **Text must be UTF-8 or UTF-16 with a byte-order mark.** A CSV exported in Windows-1252 with accented characters isn't valid UTF-8, so it fails with `UNSUPPORTED_FILE_TYPE`.
- **CSV, JSON and plain text are told apart by the declared type** (bytes can't). JSON is checked only for its first character.
- **Office checks are VBA macros only.** Embedded OLE objects, external links and DDE are not inspected. Password-protected Office files (CFB containers) and old `.doc`/`.ppt` files are `TYPE_NOT_ALLOWED`.
- **PDFs are checked by signature only.** A truncated PDF passes.
- **Image variants read the whole image into memory** (at most `UPLOAD_IMAGE_MAX_SIZE`, 50 MiB).
- **For Task 12:** recording metadata doesn't bump the asset version.
  - If attach and detach don't bump it either, a pipeline commit and an attach running at the same moment could overwrite each other's fields.
  - Attach should bump the version, or update only its own column.
- **Readiness needs ffprobe** even though nothing uses it in production until Task 9 (as you asked).

### Open questions for Phase 9 (video transcoding)
1. **Encoding ladder, profile v1:**
   - which renditions (e.g. 1080p, 720p, 480p, 360p)
   - H.264 (`libx264`) + AAC?
   - rate control: capped CRF (e.g. CRF 21 with a maxrate per rung) or fixed bitrates?
   - which `libx264` preset?
2. **Keyframes:** a fixed GOP aligned to the HLS segment length of Task 10 (e.g. 2 s keyframes for 4 or 6 s segments), so renditions switch cleanly?
3. **Fan-out:** one queue job per rendition plus a finalize job (BullMQ flows behind the port), with ids derived from the `ProcessingJob` id (e.g. `job_…-720p`)? And each rendition's timeout: `duration × 2 + 15 min`, capped at what?
4. **Source access:** FFmpeg reads the original through a presigned GET (no full download; storage serves the ranges it seeks), or each rendition job downloads the source to its workspace first?
5. **Disk-based admission:**
   - the free-disk factor (e.g. 3 × source size for a download, or a fixed headroom if reading over HTTP)
   - what happens when disk is short: hand the job back to the queue without using an attempt, after a delay of how long?
6. **Limits that should fail for good:**
   - a maximum duration (e.g. 6 h)
   - a maximum source resolution (e.g. 4K)
   - HDR or 10-bit sources: tone-map to 8-bit SDR, or reject?
7. **Progress:** update `ProcessingJob.progress` how often (every 5 %, or every 10 s)? Outbox events only on step changes, as planned?

## Phase 9 — Video transcoding

**Completed:** 2026-12-03 · **Plan task:** 9 · **Milestone:** M3 (Media ready), in progress

### Answers that shaped this phase
- **Encoding profile v1** (versioned config):
  - renditions 1080p/720p/480p/360p by the short side, never larger than the source, aspect ratio kept
  - H.264 High 8-bit yuv420p, veryfast
  - capped CRF 23, with maxrate 5/3/1.5/0.8 Mbps and bufsize 2 × maxrate
  - source fps capped at 30, constant frame rate
  - one shared AAC-LC 128 kbps stereo 48 kHz track, none when the source has no audio
  - rotation applied
  - measured peak and average bitrate recorded per rendition
- **Keyframes:** every 2 s, aligned, no scene cuts; 6 s segments in Task 10.
- **Jobs:**
  - one child per rendition, one for audio, one finalize: `job_…-1080p`, `job_…-audio`, `job_…-finalize`
  - each child retries alone
  - timeout `duration × 2 + 15 min`, 30 min to 12 h
  - a 10-minute stall watchdog (transient)
- **Source:** downloaded (streamed) to each job's workspace, never read over a presigned URL. The workspace is deleted in `finally`, with a startup sweep.
- **Disk:**
  - source × 2 + 5 GB free, else a 2 min delay with jitter, no attempt used
  - after 6 h in total, `INSUFFICIENT_WORKER_DISK` with an alert
  - document 60 GB for video workers
- **Limits (permanent):**
  - `DURATION_TOO_LONG` (over 6 h)
  - `RESOLUTION_TOO_HIGH` (above 4K, either orientation)
  - HDR/10-bit converted to 8-bit SDR with zscale, verified at startup
  - no video stream or unreadable → `CORRUPT_FILE`
- **Progress:**
  - written at most every 10 s, when it changed
  - weighted by output pixels
  - it feeds the watchdog
  - webhooks only on stage changes

### Delivered

**Queue port and adapter** (`src/common/jobs/`, `src/lib/jobs/`)
- **`JobToEnqueue.timeoutMs`:** a job's own timeout. It is stored in the BullMQ data and hidden from consumers.
- **`JobQueue.enqueueFlow`:** a parent that runs once every child has succeeded (BullMQ `FlowProducer`). Children have `failParentOnFailure`; ids the queue holds are left alone.
- **`JobDeferral`:** a consumer throws it to put the job back after a delay, **without using an attempt**. The adapter moves the job to delayed and throws BullMQ's `DelayedError`.

**FFmpeg** (`TranscoderPort`, `FfmpegTranscoder`)
- **`encodeVideo`:**
  - the filters `fps`, `scale` (lanczos) and `setsar=1`; for HDR, zscale linearise → Hable tone map → BT.709; then `format=yuv420p`
  - libx264 High, CRF, maxrate and bufsize
  - forced keyframes every 2 s, GOP = 2 s of frames, `sc_threshold 0`, CFR
  - `-progress pipe:1`
- **`encodeAudio`:** AAC-LC, stereo, 48 kHz.
- **`measureBitrate`:** streams ffprobe's packet list, giving the average and the peak per 6 s window.
- **The probe** now reports colour (transfer, primaries, matrix, range), bit depth, pixel aspect ratio, and the frame rate as a rational.
- **A stall watchdog on every encode:** no advance of FFmpeg's position for `FFMPEG_STALL_TIMEOUT` kills it, as `TRANSCODE_STALLED` (transient).
- **The startup and readiness check** now also requires the zscale (zimg), tonemap, fps and scale filters and the libx264 and aac encoders. The readiness key is renamed `ffprobe` → `ffmpeg`.

**Workspaces** (`Workspaces` port, `LocalWorkspaces` in `src/lib/workspace/`, worker only)
- **One directory per job:** `{host}.{pid}.{label}` under `WORKER_TEMP_DIR`.
- **Free bytes** come from `statfs`.
- **A startup sweep** removes workspaces whose process is gone (on this host).

**Domain and data**
- **Encoding profile v1** in `src/config/encoding-profiles.ts`, chosen by `VIDEO_PROFILE_VERSION`.
- **`planRenditions`:** rungs by the short side, no upscale, even sides, a single rendition at the source's own size below every rung. With `outputFrameRate` (capped at 30).
- **`ProcessingTask`** entity and the `processing_tasks` table (migration `20261203120000_processing_tasks`): status, attempts, progress, weight (pixels), spec, result, and `waitingForDiskSince`.
- **New permanent errors:** `DURATION_TOO_LONG`, `RESOLUTION_TOO_HIGH`, `INSUFFICIENT_WORKER_DISK`.
- **`Asset.useProfileVersion`**, and **object keys** `renditionVideo` (`…/v{n}/{rendition}/video.mp4`) and `audioTrack` (`…/v{n}/audio/audio.m4a`).

**Video pipeline** (`src/module/asset/application/processing/video/`)
- **The metadata step** records:
  - the size as displayed (rotation applied, non-square pixels stretched)
  - HDR, bit depth and the colour tags
  - the frame rate as a rational

  It enforces the duration and resolution limits; no video stream is now `CORRUPT_FILE`.
- **`TranscodingStep`:**
  - plans the renditions and the audio from the profile, with tone mapping for HDR
  - commits the task rows **before** enqueueing the flow, with the timeout from the duration
  - records `profileVersion`

  The video handler returns `handed_off`: the processing job stays `running`.
- **`RunVideoTask`:**
  1. disk admission
  2. start the task
  3. a streamed download into the workspace
  4. encode (throttled progress)
  5. measure, upload
  6. the task succeeds and the job's progress is refreshed

  The workspace is removed in `finally`. A task whose processing job already finished does nothing.
- **`RecordTaskFailure`:** a retried task waits `queued` with its errorCode; a final failure fails the task, the processing job and the asset, in one transaction.
- **`RunVideoFinalize`:** runs once every child has succeeded; its step `renditions_recorded` writes the renditions' facts and `audioTrack` into the asset's metadata, and sets progress to 100. Packaging, thumbnails and `ready` follow in Task 10.
- **Progress:**
  - `ProgressReporter`: at most every `PROGRESS_WRITE_INTERVAL`, only on change, never 100 mid-encode
  - the job's progress is the pixel-weighted average of its renditions, computed in one SQL statement
- **The consumer** dispatches `video.rendition`, `video.audio` and `video.finalize`; failures and releases are routed per type.
- **Video is still not registered in production** (it joins in Task 10, when assets can become `ready`). Video jobs wait.

**Config:**
- **New:** `VIDEO_PROFILE_VERSION`, `VIDEO_MAX_DURATION`, `VIDEO_MAX_LONG_SIDE`/`SHORT_SIDE`, `TRANSCODE_TIMEOUT_*`, `FFMPEG_STALL_TIMEOUT`, `WORKER_TEMP_DIR`, `VIDEO_DISK_*`, `PROGRESS_WRITE_INTERVAL`.
- **Checks:** the profile version must exist, and the minimum timeout must not exceed the maximum.
- **Split:** the schema's shape (`envShape`) is exported apart from the cross-field checks.

**Tests and tooling**
- **`test/support/worker-process.ts`:**
  - passes the child only the env values it can parse back. Nest writes parsed defaults, such as a duration in ms with no unit, into `process.env`.
  - a new mode, `hang-on-rendition`
- **Integration tests use their own `WORKER_TEMP_DIR`.**

### Decisions recorded
- [ADR 020](docs/adr/020-video-transcoding.md): encoding profile v1 in full, fan-out and fan-in, timeouts and the watchdog, workspaces, disk admission, limits, progress, the FFmpeg build requirements.
- [docs/processing.md](docs/processing.md):
  - the video pipeline
  - **video workers** (disk: at least 60 GB, the alert line, one `WORKER_TEMP_DIR` per worker, CPU and concurrency, timeouts)
  - the new config and error codes
  - the stricter FFmpeg check
- Also updated: plan Task 9, README §11 (the rendition and audio keys) and §12 (a worker dying mid-transcode, a worker short of disk), `.env.example`.

### Verification
- `npm test`: **530 of 530** pass. New:
  - **rendition planning:** 1080p landscape → 4 rungs; 720p → 3; 1066×600 → 480p and 360p; portrait 720×1280 → 720×1280, 480×854, 360×640; even sides; a tiny source → one rendition
  - **the frame-rate cap:** 60 → 30, 30000/1001 kept
  - **profile v1's values**
  - **FFmpeg arguments:** High, capped CRF, the keyframe flags, GOP 60 for 30 and 29.97 fps, the tone-mapping chain, BT.709 tags
  - **the AAC arguments**
  - **bitrate windows:** average, peak, a partial last window, B-frame order, junk lines
  - **probe colour, bit depth and pixel aspect**
  - **timeout bounds**
  - **progress throttling:** the interval, only on change, never 100, a failed write
  - **the task entity**
  - **workspaces:** open and remove, a clean reopen, a sweep of dead-process directories only, free bytes
  - **config**
- `npm run test:int`: **216 of 216** pass, including **11 video tests** on generated clips with real FFmpeg 9.1:
  - **1080p landscape** (5 s, 25 fps, with audio): 1080p/720p/480p/360p plus audio, all on the first attempt
    - each rendition is H.264 High yuv420p, 25 fps, video only, at the planned size, **with keyframes at 0, 2 and 4 s**
    - the audio is AAC-LC, stereo, 48 kHz
    - average and peak bitrates are recorded (peak ≥ average), and the job's progress is 100
    - the finalize job completed, and **`WORKER_TEMP_DIR` is empty**
  - **a 720p 60 fps source:** only 720p/480p/360p, **at 30 fps**, keyframes at 0 and 2 s
  - **a phone video** (1280×720 stored, 90° rotation): metadata 720×1280; renditions 720×1280, 480×854 and 360×640, **with no rotation left**
  - **HDR 10-bit PQ BT.2020:** metadata `hdr: true`, `bitDepth: 10`; the output is **yuv420p, High, BT.709**
  - **no audio:** one rendition, no audio task, `audioTrack: false`, success
  - **over the duration limit** → `DURATION_TOO_LONG`; **4096×2160** → `RESOLUTION_TOO_HIGH`. Both fail on the first attempt, with nothing planned.
  - **short disk:**
    - the child goes back to the queue: `queued`, attempts 0, `attemptsMade` 0, `waitingForDiskSince` set
    - once there is disk, it runs (attempts 1)
  - **too long without disk:** `INSUFFICIENT_WORKER_DISK` (task attempts 0, the asset failed), and the `ALERT` line logged at error
  - **a real worker process killed while encoding 480p:**
    - only 480p runs again (attempts 2, `stalledCounter` 1); the renditions already done keep attempts 1
    - finalize ran after the last child finished
    - the sweep removed the dead process's workspace, and `WORKER_TEMP_DIR` ends empty
  - **the stall watchdog:** an FFmpeg reading an input that never arrives is killed within seconds, as `TRANSCODE_STALLED` (not permanent)
- `npm run test:storage`: 34 of 34 pass.
- Lint (0 warnings), Prettier, `tsc`, build and `openapi:check` are clean (no API change). The migration applies, with no drift.
- **The worker image** builds and, against the local stack, answers readiness 200 with `ffmpeg: up`: the pinned `mwader/static-ffmpeg:9.1` has zscale, tonemap, libx264 and aac (checked directly as well).

### Known gaps
- **Videos aren't processed in production yet.** The video pipeline joins once Task 10 can make assets `ready`. Until then, video assets stay `queued`.
- **Every child downloads the whole source,** as decided: a video with four renditions and audio is downloaded five times.
- **One disk check per job:** two video workers sharing a volume could each see the same free space. One worker per volume, as documented.
- **The 6 h disk wait counts from the first deferral,** in total, and is never reset.
- **The disk alert is a log line** until Task 15 adds metrics.
- **HDR:** PQ and HLG take the same Hable tone map (`npl=100`). Dolby Vision without a compatible base layer isn't handled specially.
- **No test feeds a real variable-frame-rate source.** CFR output comes from the `fps` filter and `-fps_mode cfr`.
- **The peak bitrate assumes Task 10 cuts 6 s segments on the 2 s keyframes,** with windows aligned to 0.
- **The watchdog only sees a lack of progress.** An encode that crawls but keeps moving is stopped by the job timeout instead.
- **The encoded MP4s sit under `outputs/` with immutable caching.** Task 10 decides whether to keep them after packaging.
- **The integration suite takes longer** (about 2.5 min) because of the video encodes.

### Open questions for Phase 10 (HLS packaging and thumbnails)
1. **Packager:** FFmpeg's HLS muxer with fMP4 segments (already pinned and checked), or a dedicated packager such as Shaka Packager or Bento4? I'd use FFmpeg: no new tool to pin.
2. **Playlists:**
   - VOD playlists with `#EXT-X-INDEPENDENT-SEGMENTS`, and `CODECS` and `RESOLUTION` in the master
   - the audio as one `EXT-X-MEDIA` group, the default
   - should an audio-only variant also be listed, for very poor networks?
3. **The intermediate MP4s** (`video.mp4`, `audio.m4a`): delete them after packaging (less storage), or keep them so playlists can be rebuilt without re-encoding?
4. **Poster:**
   - which frame (e.g. at 10 % of the duration, at least 1 s in)
   - format and size (e.g. a JPEG at the largest rendition's size, or 1280 wide)
   - should black frames be skipped?
5. **Thumbnail strip (optional in the plan):**
   - on or off by default?
   - if on: one frame every N seconds (e.g. 10), tiled into sprites (e.g. 10 × 10 at 160 px wide), with a WebVTT index?
6. **Encryption:** none for now (the edge path token of Task 12 protects delivery), and AES-128 or SAMPLE-AES later?
7. **The `ready` event:** which facts it carries for Main. I'd suggest duration, dimensions, renditions (name, size, bitrates), `audioTrack`, and whether a poster and strip exist.
8. **Production:** register the video pipeline once Task 10 lands, so video assets reach `ready`?

---

## Phase 10 — HLS packaging and thumbnails

**Completed:** 2026-12-05 · **Plan task:** 10 · **Milestone:** M3 (Media ready); video is playable but **not yet enabled in production** (see Rollout)

### Answers that shaped this phase
- **Packaging:** FFmpeg behind a `PackagerPort` (Shaka Packager can replace it, e.g. for DRM).
  - HLS, fMP4 segments, VOD playlists, 6 s segments on the 2 s keyframes.
  - FFmpeg writes the segments and the per-rendition and audio playlists.
  - **Our code writes the master** from known data: `CODECS`, `RESOLUTION`, `FRAME-RATE`, `BANDWIDTH` from the measured peak, `AVERAGE-BANDWIDTH`, the `AUDIO` group.
  - **Every URI is relative.**
- **Playlists:**
  - the master lists the video renditions with one shared audio group
  - **no audio-only variant** (a player could switch to it and show black); the audio playlist stays for a future "listen only" mode
- **Intermediate files:**
  - no encoded MP4 in storage: each rendition job encodes, segments, uploads, and deletes its local files
  - the finalize job writes the master, the poster and the strip, then marks the asset ready
  - the original is kept; re-encoding always starts from it
- **Poster:**
  - 10 % of the duration (at least 1 s); near-black or flat frames (thresholds in config) fall back to 20 %, 30 %, 5 %, then the first candidate
  - 1280 px wide (or the source width), JPEG ~80, kind `poster`
- **Thumbnail strip, on by default:** from the lowest rendition; a frame every 10 s, 160 px, 10 × 10 per JPEG sheet, a WebVTT index with relative `#xywh=` references; kinds `thumbnail_sheet` and `thumbnail_vtt`.
- **Encryption:** none now; AES-128 or CENC later by re-packaging, with no re-encode.
- **`ready` event data:**
  - `durationSeconds`, the top rendition's `width`/`height`, `profileVersion`
  - `renditions` (name, width, height, average and peak bitrate)
  - `hasAudio`, `hasPoster`, `hasThumbnailStrip`
  - no keys or URLs
- **Rollout:** an on/off switch per pipeline. Video is **not** enabled in production yet. A test environment runs real sample lectures against the dev R2 bucket. Production after Task 12 and a manual end-to-end playback check.

### Delivered

**Ports and adapters**
- **`PackagerPort`** (`src/common/media/packager.port.ts`) and **`FfmpegPackager`** (`src/lib/ffmpeg/`).
  - `-c copy` into FFmpeg's HLS muxer: fMP4, VOD, `independent_segments`, `init.mp4` + `seg_{n}.m4s` + `index.m3u8`.
  - Runs in the output directory, so every URI is a bare file name.
  - **`-avoid_negative_ts disabled`:** keeps the B-frame delay and the AAC priming as edit lists, so audio and video start together (see Problems found).
  - Returns the files (playlist last), the segments, the RFC 6381 `codecs` from ffprobe (`avc1.64001f`, `mp4a.40.2`), and the average and peak bitrate measured on the segments.
- **`runTool`** (`src/lib/ffmpeg/run-tool.ts`): one child-process runner for FFmpeg and ffprobe (abort signal, stall watchdog, working directory), shared by the transcoder and the packager.
- **`TranscoderPort`:**
  - new: `captureFrame` (one PNG at a time) and `captureFrames` (one every N s by `select` on time, at a width)
  - removed: `measureBitrate` (bitrates now come from the segments)
- **`ImageProcessor`** (sharp): `frameStats` (mean and stdev of luma), `toJpeg` (no upscale, mozjpeg), `tile` (a sheet with only the rows it needs).
- **The FFmpeg readiness check** also requires the `hls` and `mp4` muxers and the `select` filter.

**Domain** (`src/module/asset/domain/`, no framework imports)
- **`hls.ts`:**
  - `buildMasterPlaylist`: version 7, independent segments, the audio group, variants by peak bandwidth (video + audio peak; averages likewise), `CODECS`, `RESOLUTION`, `FRAME-RATE`; **refuses an absolute URI**
  - `playlistUris` and `isRelativeUri`
- **`thumbnails.ts`:** tile positions, sheet count, even tile height, and the WebVTT (`HH:MM:SS.mmm`, cues back to back, the last ending at the duration, `sheet_000.jpg#xywh=…`).
- **`poster.ts`:** candidate times (10/20/30/5 %, at least 1 s, never past the end, no repeats) and the black/flat test.
- **`video-ready.ts`:** the ready event's `data`.
- **Events:** `AssetStatusChanged` carries optional `data`, and the outbox payload includes it.
- **Output kinds:** `thumbnail_strip` is renamed `thumbnail_sheet`, and `thumbnail_vtt` is added (migration `20261205120000_thumbnail_output_kinds`: `RENAME VALUE` + `ADD VALUE`, safe on a non-empty table).
- **Object keys:** `renditionVideo` and `audioTrack` are removed; the audio is HLS under `v{n}/audio/`.

**Video pipeline** (`src/module/asset/application/processing/video/`)
- **`RunVideoTask`:**
  1. encode to the workspace
  2. package as HLS there, delete the MP4
  3. upload the media files 4 at a time, then the playlist

  The task's result now holds the codecs, the bitrates measured on the segments, the segment count and the frame rate.
- **The finalize job's steps,** each checkpointed, with its outputs committed with its checkpoint:
  - `renditions_recorded`
  - **`master_playlist`:** the master, plus `hls_master`, `hls_rendition` (one per rendition, with its facts) and `audio` outputs
  - **`poster`:**
    - from the top rendition: the init plus the one segment holding each candidate, one frame, the luma test
    - `poster.jpg`, kind `poster` with `atSeconds`
  - **`thumbnails`:** from the lowest rendition (init + all segments), the sheets and `thumbnails.vtt`; skipped when `THUMBNAILS_ENABLED=false`
  - `finalizing`: `ready`, with the event's `data`
- **The finalize job gets the same duration-based timeout as the children.**

**Pipeline switches** (`PipelineSettings`)
- **`PIPELINE_{VIDEO,DOCUMENT,IMAGE,FILE}_ENABLED`**: video off, the others on.
- **`ProcessingPipelines.registry()`** registers only the switched-on pipelines; the hard-coded production list is gone.
- **The consumer skips a queue all of whose pipelines are off,** and logs it.
- **A job of a switched-off pipeline that reaches a worker** goes back to the queue without using an attempt (`JobDeferral`, every `PIPELINE_DISABLED_RECHECK`).
- **A pipeline name that doesn't exist** fails with `PipelineNotAvailableError`.

**Config:**
- **New:**
  - `PIPELINE_*_ENABLED`, `PIPELINE_DISABLED_RECHECK`
  - `POSTER_MAX_WIDTH`, `POSTER_QUALITY`, `POSTER_BLACK_LUMA_MAX`, `POSTER_FLAT_STDEV_MAX`
  - `THUMBNAILS_ENABLED`, `THUMBNAIL_INTERVAL`, `THUMBNAIL_WIDTH`, `THUMBNAIL_COLUMNS`, `THUMBNAIL_ROWS`, `THUMBNAIL_QUALITY`
- **Updated:** `.env.example`.

**Tests and tooling**
- **devDependencies:** `hls.js` 1.7.4 and `playwright-core` 1.65.2. The browser is a branded Chrome or Edge: `PLAYBACK_BROWSER_CHANNEL`; CI uses the runner's Chrome.
- **The worker-process harness:** `hang-on-rendition` no longer overrides the pipelines; the spawner passes `PIPELINE_VIDEO_ENABLED=true`.

### Decisions recorded
- [ADR 021](docs/adr/021-hls-packaging-and-thumbnails.md):
  - packaging (encode then segment, the port, upload order, A/V sync)
  - the object layout and output kinds
  - the master playlist and bitrate measurement
  - poster, thumbnail strip, room for encryption
  - finalize and the ready event
  - the pipeline switches and the rollout
- [ADR 020](docs/adr/020-video-transcoding.md) amended in place: bitrates and the no-MP4 storage now follow ADR 021.
- [docs/processing.md](docs/processing.md): the video pipeline's steps and outputs, **switching a pipeline off**, the new config, the stricter FFmpeg check.
- Also updated:
  - plan Task 10
  - README §5.2 (the video steps), §11 (the audio HLS and thumbnail keys; no MP4s) and §12 (a finalize crash; a switched-off pipeline)
  - CLAUDE.md (the switches, the playback browser)
  - CI (`PLAYBACK_BROWSER_CHANNEL=chrome`, a Chrome check)

### Verification
- `npm test`: **577 of 577** pass. New:
  - **master playlist:** the audio group, order, bandwidth sums, no audio, refusing absolute URIs
  - **URI extraction and relativity**
  - **media playlist parsing**
  - **`segmentBitrates`:** average, peak, a short tail, a single segment, peak ≥ average
  - **`codecString`** for High/Main/Constrained Baseline and LC/HE-AAC
  - **thumbnail layout and WebVTT:** sheet change after 100, hours
  - **poster candidates and the black/flat test**
  - **ready data**
  - **config:** switches, defaults, bounds
- `npm run test:int`: **220 of 220** pass, including **15 video tests** on generated clips with real FFmpeg 9.1, MinIO and BullMQ:
  - **1080p with audio:**
    - `ready` after `validation → … → master_playlist → poster → thumbnails → finalizing`
    - outputs: 1 master, 4 renditions, audio, poster, 1 sheet, the VTT
    - the master's audio group and per-variant attributes (`avc1.64…,mp4a.40.2`, 25.000 fps, peak ≥ average), lowest first
    - **every URI in the master, the 5 media playlists and the WebVTT is relative**; VOD with `#EXT-X-ENDLIST`
    - keyframes at 0/2/4 s in the stored segments
    - **storage holds only HLS, the poster and the thumbnails (no `.mp4` but `init.mp4`), and the workspace is empty**
    - **one ready event**, exactly the agreed fields, **with no URL or key**
  - **a 20 s clip whose first 3 s are black:**
    - segments of **6, 6, 6 and 2 s** in every rendition and the audio, the same boundaries in every rendition
    - **the poster comes from 4 s (20 %)**, a 1280 × 720 JPEG that isn't black
  - **125 s at 5 fps:**
    - **13 thumbnails** on one 1600 × 180 sheet
    - cues back to back from 0 to 125 s
    - every `#xywh` matches its tile and lies inside the sheet
  - **no audio:** the exact master (no `EXT-X-MEDIA`, no `AUDIO=`, video-only `CODECS`), no audio playlist, `hasAudio: false`
  - **finalize crash:** writing `thumbnails.vtt` fails once, then the finalize job's second attempt
    - one row per output (5, all different keys)
    - **one `asset.processing.completed`**
  - **playback:** hls.js in headless Edge (Chrome in CI) plays the master **from MinIO through a local static proxy**
    - levels 640×360 / 854×480 / 1280×720 and one audio track
    - **a forced switch up to 720p and back down to 360p**, each switched and buffered
    - `currentTime` past 3 s, no fatal error
    - **video and audio both buffered from 0** (in sync)
  - **Task 9's cases** now run through to `ready`: 60 fps → 30, rotation, HDR, limits, disk admission, a killed 480p (alone retried; finalize after the last child)
  - **job-queue wiring:** by default the worker consumes the document and image queues and **not video**, and logs why
- `npm run test:storage`: 34 of 34 pass.
- Lint (0 warnings), Prettier, `tsc` and build are clean. `docs/openapi.json` is regenerated: the output-kind enum lists `thumbnail_sheet` and `thumbnail_vtt` in place of `thumbnail_strip`. The migration applies, with no drift.
- **The pinned worker FFmpeg image** (`mwader/static-ffmpeg:9.1`) has the `hls` and `mp4` muxers and the `select` filter (checked directly).
- **No intermediates in storage:** the dev and test buckets (originals and outputs) were checked and are empty; Task 9 never ran video outside tests.

### Problems found and fixed during the phase
- **Lip sync:** with FFmpeg's default, the packaged video started **80 ms after the audio** in hls.js.
  - Cause: the B-frame delay was shifted into the timeline, while the AAC priming wasn't trimmed. Audio and video are packaged separately, so the shifts differed.
  - Fix: `-avoid_negative_ts disabled`. Both become edit-list offsets and start at 0. Measured in Edge before and after; the playback test now asserts it.
- **Keyframe test:** the stored segments, probed as init plus segments, showed keyframes at 0.08/2.08/4.08 s. This was the same bug; they are at 0/2/4 after the fix.

### Rollout (video)
1. **Now:** `PIPELINE_VIDEO_ENABLED=false`, the default, in production. Video uploads are accepted and wait `queued`; no attempt is used.
2. **Next, the team's step:** a **test environment** with `PIPELINE_VIDEO_ENABLED=true` runs **real sample lectures** against the **dev R2 bucket**. It was not run here: it needs that environment's R2 credentials.
   - Check: long lectures (1–3 h), a phone recording, a screen recording at a low frame rate, a file with no audio.
   - Confirm: posters look right, thumbnails line up with the timeline, playback in Safari (native HLS) and hls.js, and worker disk and time per hour of video.
3. **Production:** enable **only after Task 12** (delivery tokens and the edge verifier), after a **manual end-to-end playback check** through the real path: Main signs the token, the edge verifies it, the CDN serves the relative URIs.

### Known gaps
- **The live run against R2 with real lectures** is pending (Rollout step 2).
- **The finalize job has no disk admission.** It needs at most the lowest rendition plus two segments, about 2.2 GB for 6 h at 360p's cap, inside the 5 GiB headroom.
- **Thumbnails of a long video decode the whole lowest rendition** (fast at 360p, but it scales with the duration).
- **Bitrates include the fMP4 overhead,** which is what a player downloads, so `BANDWIDTH` runs a few percent above the encoder's maxrate.
- **A stored segment is re-uploaded if its rendition job is retried.** Nothing is served before `ready`, and the immutable cache headers matter only after it.
- **Safari's native HLS was not tested here** (Windows). It is part of the Rollout step 2 check.
- **The integration suite takes longer:** the video file alone is about 110 s.

### Open questions for Phase 11 (outbox and webhooks to Main)
The plan already fixes HMAC-SHA256 over `timestamp + "." + rawBody` with a key id, the envelope, about 24 h of retries then `dead`, an admin replay, and one in-flight event per asset. Still open:
1. **Main's endpoint and secrets:**
   - one webhook URL per environment for every event type?
   - the header names (e.g. `X-Streaming-Signature`, `X-Streaming-Timestamp`, `X-Streaming-Key-Id`)
   - the timestamp tolerance Main enforces (e.g. 5 min)
   - how the shared secret is handed over and rotated (current + previous key id, as for service tokens)
2. **Responses:** is any 2xx success? Should some codes (e.g. 400, 410) mark the event `dead` at once instead of retrying for 24 h?
3. **A dead event and ordering:** while one of an asset's events is `dead`, do its later events wait until it is replayed, or go out (Main ignores stale `assetVersion`s anyway)? I'd let them go out and alert on the dead one.
4. **Payload:** each event carries only its change (status, `errorCode`, and `data` for `ready`) and Main fetches the full asset when it needs it. Or a full asset snapshot in every event?
5. **Coarse progress milestones:** none for now (stage changes only), or e.g. a `processing` event at 25/50/75 % of transcoding?
6. **Dispatcher:** a polling loop in the worker (`FOR UPDATE SKIP LOCKED`, every 1–2 s), or the `webhooks` BullMQ queue? I'd poll: the outbox is the source of truth, and there's no second copy to reconcile.
7. **Replay endpoint:** `POST /internal/v1/admin/events/replay` by time range or asset, with the normal service token or a separate admin scope? And how long published events are kept (e.g. 30 days)?

---

## Phase 11 — Outbox and webhooks to Main

**Completed:** 2026-12-05 · **Plan task:** 11 · **Milestone:** M4 (Main integration): Main is told about every published status change

### Answers that shaped this phase
- **Endpoint and secrets:**
  - one webhook URL per environment, for every event type
  - headers `X-Streaming-Signature: v1=<hex HMAC-SHA256 of "${timestamp}.${rawBody}">`, `X-Streaming-Timestamp` (unix seconds), `X-Streaming-Key-Id`, `X-Streaming-Event-Id`, `X-Streaming-Event-Type`, `X-Correlation-Id`
  - 5 min allowed drift; **every attempt re-signed** with a fresh timestamp, same `eventId`
  - Streaming signs with one current key; Main accepts current + previous. Rotation: Main adds the new key → Streaming switches → Main removes the old one after 24 h. Secrets ≥ 32 random bytes, never in git.
- **Responses:** any 2xx delivered; 400/410/422 dead at once; everything else retried (401/403/404 too, with an alert on a run of them); `Retry-After` honoured on 429/503; 10 s timeout; no redirects.
- **Ordering:** **none per asset**, no per-asset blocking. Creation order, best effort; Main ignores events whose `assetVersion` isn't newer. A dead event never blocks later ones.
- **Payload:** envelope `eventId`, `eventType`, `schemaVersion`, `occurredAt`, `assetId`, `assetVersion`; `data` = `status`, `assetType`, plus `errorCode`/`errorMessage` (failed) or the Task 10 ready data (completed). No snapshot, keys or URLs.
- **Event types:** the six of the contract. **`asset.processing.progress` removed**: Main polls `GET /assets/{id}` for progress.
- **Dispatcher:** a polling loop in the worker; claim 50 in a short transaction (`FOR UPDATE SKIP LOCKED`, lease 60 s), commit, then send with concurrency 10; poll every 1 s with work, 2–5 s idle; retries 10 s, 30 s, 1 min, 5 min, 15 min, 30 min, then hourly, with jitter, up to 24 h, then dead. **The unused `webhooks` BullMQ queue removed** from the code comments and docs.
- **Replay:** `POST /internal/v1/admin/events/replay` by asset or time range, optional `eventType`, `status` (dead by default), `dryRun`, at most 10,000 per call; same `eventId`, fresh retry budget.
- **Auth:** the same service token, with a `scope` claim: `streaming:internal` for every route, `streaming:admin` for `/admin` routes and the admin retry route.
- **Retention (config):** sent 30 days, dead 90 days; the purge comes in Task 14.

### Delivered
- **Outbox writes (asset module):**
  - only the six published types are written; `queued` and `deleting` still increment `version`, with no event (`STATUS_EVENT_TYPES`)
  - the stored payload is exactly the webhook's `data` (`eventData()`): `status`, `assetType`, `errorCode` + `errorMessage` on failure (a fixed sentence per code, `failure-messages.ts`), the ready facts at the top level on completion
  - each row records the request's correlation id; `nextAttemptAt` and `deliveryStartedAt` start at `occurredAt`
- **Migration `20261205130000_webhook_delivery`** (hand-written, works on a non-empty table):
  - status `published` → `sent`, `published_at` → `sent_at` (renamed, not recreated)
  - new columns `correlation_id`, `delivery_started_at` (filled from `created_at`, then NOT NULL), `leased_until`, `lease_owner`, `dead_at`, `last_status_code`; index on `occurred_at`
  - existing `asset.queued`/`asset.deleting` rows deleted; existing payloads reshaped to the new `data`
- **`EventPublisher` port** (src/common/events) and its adapter, **`HttpWebhookPublisher`** (src/lib/webhooks, `WebhooksModule`, global, worker only):
  - signs every attempt (`webhook-signature.ts`, with `verifyWebhookSignature` as Main's reference)
  - classifies responses and parses `Retry-After` (seconds or HTTP date) (`webhook-response.ts`)
  - `fetch` with `redirect: 'manual'`, the caller's `AbortSignal` plus the timeout, body never read
  - disabled without `WEBHOOK_URL`
- **Outbox module** (src/module/outbox):
  - domain: `OutboxEvent`, `webhookEnvelope()`, the retry policy (`retryDelayMs`, `afterFailure`), `ReplayTooLargeError`
  - application: `OutboxStore` port, `OutboxSettings`, **`DeliverOutboxBatch`** (claim → send with bounded concurrency → record; a request starts only while it fits in the lease; shutdown releases unanswered events without an attempt; alerts), **`ReplayEvents`**
  - infrastructure: `PrismaOutboxStore` (the claim and replay as single SQL statements; every result write conditional on still owning the lease), settings from env
  - interfaces: **`OutboxDispatcher`** (the polling loop, worker) and **`AdminEventsController`** (api)
  - modules: `OutboxModule` (shared), `OutboxJobsModule` (WorkerModule), `OutboxHttpModule` (ApiModule)
- **Scopes:**
  - `ServicePrincipal.scopes` from the token's `scope` claim
  - `ServiceScopeGuard` (global, in `ServiceScopeModule`, imported after `AuthenticationModule` so it runs second): `streaming:internal` by default, `streaming:admin` on `/admin` paths and `@RequireScope(SERVICE_SCOPES.admin)` routes; otherwise 403 `INSUFFICIENT_SCOPE` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="…"`
  - the planned `POST /assets/{id}/retry` requires `streaming:admin`
  - `npm run token:dev -- --admin`; test tokens carry `streaming:internal` by default
- **Config:** `WEBHOOK_URL`, `WEBHOOK_SIGNING_KEY_ID`, `WEBHOOK_SIGNING_SECRET` (required together; secret ≥ 43 base64 characters), `WEBHOOK_DISPATCHER_ENABLED`, `WEBHOOK_REQUEST_TIMEOUT`, `WEBHOOK_BATCH_SIZE`, `WEBHOOK_CONCURRENCY`, `WEBHOOK_LEASE` (≥ 2 × timeout), `WEBHOOK_POLL_*`, `WEBHOOK_RETRY_SCHEDULE` (a duration list), `WEBHOOK_RETRY_JITTER`, `WEBHOOK_RETRY_WINDOW`, `WEBHOOK_MISCONFIGURED_ALERT_AFTER`, `WEBHOOK_REPLAY_MAX_EVENTS`, `OUTBOX_SENT_RETENTION`, `OUTBOX_DEAD_RETENTION`
- **API contract:** `replayEvents` added; every operation documents `403`; the bearer scheme describes the scopes. `docs/openapi.json` regenerated (additive).
- **Docs:** ADR 022 (new), ADR 009 and 018 amended; **docs/webhooks.md** (for Main: verify, apply, status codes, replay, rotation); docs/service-auth.md (scopes); README §7.2 (no per-asset ordering, no progress event, the headers and retry rules) and the queue list; plan Task 11 and the queue line; CLAUDE.md; .env.example

### Decisions recorded
- ADR 022: endpoint and signing, response handling, **no per-asset ordering**, the payload and six event types, the outbox as the queue (no `webhooks` queue), the dispatcher's claim/lease/send, replay, scopes, retention.
- Choices made within the answers:
  - **`errorMessage` is a fixed sentence per `errorCode`**, never an exception message (which can name paths or hosts).
  - **Lease times use the database clock** (`now()` in the claim), so instances with skewed clocks never see a lease differently. Retry times use the worker's clock; skew only shifts them.
  - **A request starts only while it fits in the lease** (timeout × 1.25 left); otherwise the event is released. Only a result write delayed past the lease can cause a second send, which Main dedupes.
  - **No attempt starts past the window:** if the next delay (or `Retry-After`) lands after `deliveryStartedAt + 24 h`, the event is dead now.
  - **Replay touches only `sent`/`dead` events** (`status`: `dead`, `sent`, `any`), never pending ones, so it can't disturb a send in flight. `assetId` and a time range may be combined; `from`/`to` go together.
  - **A custom scope guard, not `@nestjs/authorization`:** one claim per route doesn't need policies on every handler. An admin-only token can't call internal routes.
  - **The int-test environment sets `WEBHOOK_DISPATCHER_ENABLED=false`,** so no test ever sends to a `WEBHOOK_URL` from a developer's `.env`.

### Verification
- `npm test`: **733 of 733** pass. New:
  - **retry policy:** the schedule (the last delay repeats), jitter bounds, `Retry-After` as a minimum, dead past the 24 h window (exactly at the edge still retries)
  - **signature:** the HMAC over `timestamp.body` with a fixed vector; verification accepts the previous key and drift up to 5 min, rejects unknown keys, stale or future timestamps, a changed body, the wrong key, inherited property names as key ids
  - **response classes:** 2xx delivered; 400/410/422 rejected; 401/403/404 retried and flagged; redirects, 429, 5xx retried; `Retry-After` only on 429/503, in seconds or as an HTTP date
  - **the HTTP publisher against a local server:** the envelope and every header, a valid signature, a fresh timestamp per attempt, no redirect followed, timeout, connection refused, abort on shutdown
  - **`DeliverOutboxBatch`:** claim with the lease, bounded concurrency, sent/retry/dead records, the misconfiguration alert once per run, release when the lease is too short, release without an attempt on shutdown, a publisher that throws (a failed attempt), a failed result write
  - **replay:** dry run (even above the maximum), the limit, `REPLAY_TOO_LARGE`; the request schema (filters, ranges, defaults, unknown fields, no `asset.queued` or `progress` type)
  - **scopes:** `requiredScopes` (admin paths, declared scopes), `parseScopeClaim`, the guard (403 + `WWW-Authenticate`, fail closed, public routes), the provider reading the claim
  - **domain:** `eventData` (failure message, unknown codes, ready facts at the top level), no events for queued/deleting
  - **config:** defaults, the duration list, required key id + secret with a URL, lease ≥ 2 × timeout, idle min ≤ max, bounds
- `npm run test:int`: **244 of 244** pass, including **16 new webhook tests** (test/webhooks.int-spec.ts) against PostgreSQL and a fake Main over real HTTP that verifies every signature as Main must:
  - **every event delivered**, signed, with the exact envelope; `X-Correlation-Id` is the request's id, or the event id for a worker step
  - **Main down** (connection refused): events wait, retry, and each arrives **exactly once** after Main is back
  - **a retry is re-signed:** later timestamp, different valid signature, same `eventId` and body
  - **400, 410, 422:** dead after one attempt, with an `ALERT`
  - **500, 401 and a timeout** (Main answering after 2 s against a 1 s limit): pending, `attempts` 1, the next attempt scheduled
  - **a run of 404s:** one misconfiguration `ALERT`
  - **`Retry-After: 2`** on a 429: the second attempt ≥ 1.9 s later, though the schedule says 300 ms
  - **a dead `asset.uploaded`** doesn't hold back the same asset's later events
  - **two dispatchers** (different owners), 24 events, small batches: never two requests for one event at once, each delivered once
  - **a crashed claim:** live lease → nothing claimed; after it expires another dispatcher sends each event once; the dead worker's late write is refused
  - **replay through the API:** dry run counts and changes nothing; a real replay resets the event (attempts 0) and it is resent with the **same `eventId` and body**; over the maximum → 422 `REPLAY_TOO_LARGE`, nothing changed; a token without `streaming:admin` → 403, nothing changed
  - **key rotation:** Main adds the new key, Streaming switches, the new key verifies; Main drops the old key, the new one still verifies, and an event signed with the old one gets 401 and is kept for retry
  - **8 new service-auth tests:** internal routes refuse tokens without `streaming:internal` (no claim, another scope, admin only); `/admin` refuses an internal-only token; admin tokens pass; the retry route needs admin (then reaches its 501); **no token is still 401, not 403**; health stays public
  - the existing suites updated: no `asset.queued` events, the flat ready payload
- `npm run test:storage`: 34 of 34 pass.
- `npm run lint` (no warnings), Prettier, `tsc`, `npm run build` clean. `npm run openapi:check` up to date. `prisma migrate diff`: no drift.

### Problems found and fixed during the phase
- **The scope guard ran before authentication,** so every request got 403, a missing token included. Nest runs global guards in module scan order, and `ServiceAuthModule` is scanned before the `AuthenticationModule` it imports. Fixed by moving the guard into `ServiceScopeModule`, imported after `AuthenticationModule`; a test checks a missing token is 401.
- **A stopped dispatcher kept its aborted signal,** so a later `pollOnce()` released every event unsent. It now gets a fresh `AbortController` after `stop()`.
- **Existing tests expected `asset.queued` events** (by name and by count) and the nested ready payload; updated.

### Known gaps
- **Main's tokens must carry `scope` from this release on.** Without it every call gets 403. Main's change has to ship together with this one (Main's side, below).
- **Alerts are log lines** (`ALERT webhook …`); outbox lag and dead-event metrics come in Task 15.
- **The retention purge isn't wired yet** (Task 14); sent and dead rows accumulate until then.
- **An outbox row is deleted with its asset** (cascade). Task 13 must keep the asset row until `asset.deleted` has been sent.
- **A new event can wait up to the idle poll (2–5 s)** before it is sent; the writer doesn't wake the dispatcher.
- **`WEBHOOK_URL` may be http.** Production must use https; it isn't enforced.
- **Replaying a `sent` event is a no-op on Main** while Main still has its `eventId` (by design). To make Main re-apply it, Main drops its dedupe record first.
- **Tested against a fake Main only;** the .NET receiver needs its own test against these rules.
- `POST /assets/{id}/retry` now requires `streaming:admin` but still answers 501 (planned).

### Open questions for Phase 12 (delivery tokens and edge verifier)
The plan fixes HMAC-signed tokens in the URL path (`/{scope}/{assetId}/{token}/{path}`), keys rotated by `kid` with current + previous accepted, Main signing locally, a Cloudflare Worker as the default verifier with the token kept out of the cache key, and the playback/download session endpoints only as fallbacks. Still open:
1. **Token format:** a minimal custom one (`base64url(claims).base64url(HMAC-SHA256)`) or a JWT (HS256)? Claim names (`aid`, `scp`, `exp`, `kid`, optional `sub`), and should `sub` (the user) be in it at all, given it ends up in CDN logs?
2. **Keys:** one delivery signing key per environment shared by Main, Streaming and the edge, separate from the webhook secret? How is it handed to the Worker (Worker secret) and rotated (same 3 steps as webhooks)?
3. **Lifetime:** the default for `play` (video duration + buffer, capped at e.g. 6 h?) and for `download` (e.g. 1 h)? Clock skew allowed at the edge?
4. **What each scope may fetch:** `play` = the HLS files, poster and thumbnails of a ready video; `download` = the published file of a document/file/image (and images' variants)? Anything else 403.
5. **Downloads:** the `Content-Disposition` filename: the user's original `fileName` (needs to be in the token or looked up), or `{assetId}.{ext}`?
6. **Edge origin and cache:** the Worker reads R2 through a binding (no public bucket) and caches with the Cache API, keyed by the path without the token? Cache TTLs for segments vs playlists, and is a purge on deletion needed (Task 13), or is the TTL enough?
7. **Delivery host and CORS:** one delivery hostname per environment (e.g. `media.<domain>`)? Which origins may fetch (hls.js on the LMS domain needs CORS)?
8. **Where the Worker lives and how it's tested:** in this repo (e.g. `edge/cloudflare-worker/`) with its own build, tested in CI with Miniflare/workerd (the "second viewer from cache" check), plus a manual check on a real Cloudflare zone?
9. **Fallback endpoints:** build `POST /internal/v1/playback-sessions` and `download-sessions` now (same signer, returning the URL), or leave them planned until Main needs them?
10. **Revocation:** rely on short lifetimes only, or a deny list at the edge (e.g. KV by asset or user) for takedowns?

---

## Phase 12 — Delivery tokens and edge verifier

**Completed:** 2026-12-05 · **Plan task:** 12 · **Milestone:** M4 (Integrated) complete: playback, viewing and downloads are token-checked at the edge and cached, without Streaming on the path

### Answers that shaped this phase
- **URL scheme (changes the plan):**
  - play `/play/{assetId}/v{profileVersion}/{token}/{path}` (e.g. `master.m3u8`); the edge reads `outputs/{assetId}/v{pv}/{path}`
  - view `/view/{assetId}/{token}/{path}` (images, image variants, a video's poster)
  - download `/download/{assetId}/{token}/{displayFileName}`
  - cache key = the path without the token (keeps `v{pv}`); the download name is never in the cache key or the storage lookup
- **Token v1:** `v1.{base64url(JSON claims)}.{base64url(HMAC-SHA256 over "v1." + claimsPart)}`; claims `aid`, `scp` (play | view | download), `pv` (required for play), `exp`, `kid`, optional `sid`; **no user id**; shared test vectors (keys, claims, tokens, expired, wrong scope, wrong asset, tampered) for Streaming, the Worker and Main.
- **Keys:** one delivery key set per environment, separate from the webhook secret and the service-token keys. Main and Streaming sign with one current `kid`; the edge verifies with current + previous (a Worker secret, JSON `kid → secret`). Rotation: edge → signers → remove the old key after 24 h.
- **Lifetimes (config):** play = duration + 1 h (min 1 h, max 6 h), view 24 h, download 1 h; edge skew 60 s.
- **Scopes:** play = playlists, segments and the thumbnail strip under the version folder; view = an image, its variants, a video's poster (inline); download = the delivered file of a document, generic file or image (attachment). The token's `aid` and `pv` must match the path; anything else 403.
- **Download name:** Main appends the original name as the last segment; the edge uses it only for `Content-Disposition` (sanitized, RFC 6266 with UTF-8 `filename*`). Per-request headers are added after the cache lookup, never cached.
- **Origin and cache:** R2 binding (private bucket), Cache API, 1-year edge TTL, `Cache-Control: private` with a modest max-age to the browser; no purge on deletion; HEAD and Range.
- **Host and CORS:** one delivery hostname per environment on a custom domain; CORS from configured LMS origins (GET, HEAD, OPTIONS; Range; Content-Length and Content-Range exposed; no credentials), added after the cache lookup.
- **Worker:** `edge/cloudflare-worker/`, its own package and build; CI tests with Cloudflare's Vitest integration; a documented manual staging check and manual `wrangler deploy`.
- **Fallback endpoints, built now:** `playback-sessions`, `download-sessions` and a view equivalent, internal scope, ready assets only, the same signer, the full URL and expiry.
- **Revocation:** short lifetimes plus a deny list by asset id at the edge (Workers KV, ~60 s in-memory per Worker), written through an `EdgeDenyList` port (Cloudflare KV + no-op) by `POST /internal/v1/admin/assets/{id}/block` (admin scope) and, in Task 13, on deletion. Entries expire after 24 h. No user-level revocation.

### Delivered
- **Token v1** (ADR 023 §1):
  - the reference implementation, `src/lib/delivery/delivery-token.ts` (sign, verify in the spec's order with a reason per failure)
  - **the shared vectors**, docs/delivery-token-vectors.json, generated by `npm run delivery:vectors` (scripts/delivery/): 3 signing cases, 23 verification cases (every failure reason, rotation, skew edges, a 24 h limit, claims in another order with an unknown claim), 21 path cases
  - the verifier also refuses tokens expiring more than 24 h ahead, so no token outlives a deny-list entry
- **`DeliveryTokenSigner` port** (src/common/delivery) and `HmacDeliveryTokenSigner` (`DeliveryTokensModule`, global, api)
- **The edge Worker**, `edge/cloudflare-worker/` (its own package, lock file, `tsconfig`, `wrangler.jsonc` with staging and production sections):
  - `token.ts` (Web Crypto, constant-time verify), `routes.ts` (paths → keys, cache keys; anything else 404), `deny-list.ts` (KV with a per-instance memory, fail open), `headers.ts` (CORS, RFC 6266 `Content-Disposition`), `index.ts` (route → token → deny list → cache → R2 → per-request headers)
  - edge cache `public, max-age=31536000, immutable`; browser `private, max-age=600`; `X-Edge-Cache: HIT|MISS|BYPASS`; `X-Content-Type-Options: nosniff`
  - HEAD from the cache or `R2.head`; Range straight from R2 (206, 416); `If-None-Match` → 304; objects over 500 MiB served, not cached
  - `view` of the delivered file only when it is an image (no inline documents)
  - misconfigured keys → 500 (fail closed)
- **One fixed key for the delivered file:** `outputs/{assetId}/file` for documents, generic files and images (`ObjectKeys.deliveredFile`; `documentFile` and `safeFileName` removed). `npm run storage:relocate` moves files published before (dry run; `--apply`).
- **Ready data for documents, files and images:** `contentType`, `sizeBytes`; images also `width`, `height`, `variants` (`name`, `width`, `height`), so Main can build view URLs and the download name. Image variant outputs record their `name`.
- **Delivery module** (src/module/delivery):
  - domain: URL building, play lifetime, errors (`ASSET_NOT_READY` 409, `NOT_DELIVERABLE` 422, `DELIVERY_NOT_CONFIGURED` 503, `EDGE_DENY_LIST_NOT_CONFIGURED` 503)
  - application: `CreateDeliverySession` (playback, view, download), `BlockAsset`, `DeliverySettings`
  - interfaces: `DeliverySessionsController` (`POST /internal/v1/playback-sessions`, `/view-sessions`, `/download-sessions`) and `AdminAssetsController` (`POST /internal/v1/admin/assets/{assetId}/block`, `streaming:admin`)
- **`EdgeDenyList` port** (src/common/edge) with the Cloudflare KV adapter (REST API, multipart value, `expiration_ttl`) and the no-op adapter (`EdgeDenyListModule`, global, api)
- 503 domain errors now render with their code and message (an operational state, not a bug); other 5xx stay hidden.
- **Config:** `DELIVERY_BASE_URL`, `DELIVERY_SIGNING_KEY_ID`, `DELIVERY_SIGNING_SECRET` (all three or none), `DELIVERY_PLAY_TTL_EXTRA/_MIN/_MAX`, `DELIVERY_VIEW_TTL`, `DELIVERY_DOWNLOAD_TTL` (each ≤ 24 h), `EDGE_DENY_LIST` (`none` | `cloudflare-kv`), `CLOUDFLARE_KV_NAMESPACE_ID`, `CLOUDFLARE_KV_API_TOKEN`, `EDGE_DENY_LIST_TTL` (≥ the longest token lifetime)
- **CI:** a separate `edge` job (typecheck, tests, a `wrangler deploy --dry-run` bundle, telemetry off). The service's TypeScript, Vitest and Docker builds exclude `edge/`. The int env pins `EDGE_DENY_LIST=none`.
- **Docs:** ADR 023 (new, with the normative token spec), ADR 012 and 019 amended; **docs/delivery.md** (URLs and signing for Main, the fallback endpoints, Worker setup, deploy, the staging check, key rotation, blocking); docs/webhooks.md (the new ready data); docs/processing.md (keys); README §5.3, §5.4, §7.1, §7.4, §11, §13; plan Task 12; CLAUDE.md; .env.example. `docs/openapi.json` regenerated (additive).

### Decisions recorded
- ADR 023: the token spec, URL scheme and key mapping, lifetimes, scopes, download names, origin and cache, host and CORS, the Worker and its tests, the fallback endpoints, the deny list, keys.
- Choices made within the answers:
  - **The delivered file has one fixed key** (`outputs/{assetId}/file`): the answers keep the name out of the storage lookup, so the old `file/{name}` and `images/original.{ext}` keys couldn't be found by the edge. An image is viewed at the path `file`.
  - **`view` of `file` only serves images** (checked on the stored content type): a document is never shown inline on the media domain.
  - **The edge refuses tokens expiring more than 24 h ahead** (`lifetime_too_long`), so the 24 h deny-list entry always outlives every token for the asset.
  - **Range requests bypass the edge cache** and read only the range from R2; full reads are cached.
  - **A KV outage fails open** (serves, logged); a token problem always fails closed.
  - **Browser max-age 600 s** (`BROWSER_MAX_AGE_SECONDS`): short enough that a block reaches viewers within minutes.
  - **The fallback endpoints answer 200** (they create nothing) and need no idempotency key; download names default to the uploaded name with the real type's extension.
  - **The block endpoint answers 503 without a deny list**, never a silent no-op. Blocking again extends the entry. No unblock endpoint (delete the KV key).
  - **The Worker's package uses Vitest 5**, which Cloudflare's plugin (`@cloudflare/vitest-plugin`, the renamed `vitest-pool-workers`) needs; the service stays on Vitest 4.1.
  - **The handler takes the time as a parameter,** so tests move time without fake timers.

### Verification
- `npm test`: **805 of 805** pass. New:
  - **token v1 against the shared vectors:** every signing case byte for byte, every verification case with its reason; the file is up to date with the generator; every failure reason covered; overlong tokens, `pv` ignored outside play, inherited property names as key ids
  - **path cases tied to `ObjectKeys`:** each edge path reads the key the layout function builds
  - **the signer:** round trip through the verifier, whole-second `exp`, `pv` only for play, disabled without a key
  - **the Cloudflare KV adapter** against a local HTTP server: the URL (`asset:{id}`, `expiration_ttl`, never under 60 s), bearer token, multipart value; HTTP and API failures
  - **lifetimes and URLs:** duration + 1 h within 1–6 h; the three URL shapes; download names percent-encoded
  - **ready data:** a document's real type and size; an image's size and variants, smallest first; a name derived for older variant rows
  - **schemas and config:** the download name check; delivery settings all-or-none; lifetimes ≤ 24 h; the deny-list TTL ≥ the longest lifetime; KV settings required together
- `npm run test:edge` (the Worker, in workerd): **95 of 95** pass:
  - all 23 verification vectors and 3 signing vectors, all 21 path cases
  - a valid play token serves the master; **a second viewer's token gets `X-Edge-Cache: HIT`** (the token isn't in the cache key); the cached copy has the 1-year edge `Cache-Control` and no CORS or `Content-Disposition`
  - **a 2-hour lecture's token (duration + 1 h) still serves a segment at 2 h 55 min, while a 5-minute token gets 403 `expired` at 10 min**
  - **403** for expired, extended-expiry (`bad_signature`), corrupted, view-scope, other-asset, other-version, unknown-key and garbage tokens, **even when the object is cached**; the previous key accepted
  - Range (206 with `Content-Range`, a suffix range, 416), HEAD cold and warm, 304 on `If-None-Match`
  - CORS for allowed origins (and on a 403), none for others; preflight 204 / 403
  - downloads as attachments with RFC 6266 names (ASCII fallback, UTF-8 `filename*`), **two names sharing one cache entry**; images and posters inline; **a PDF refused through view**; scopes not interchangeable
  - **the deny list refuses a cached asset**; the per-instance memory; KV down → served
  - 404 for unknown paths and missing objects, 405 for POST, large objects not cached, bad keys → 500
- `npm run test:int`: **257 of 257** pass (the full run had 256; the OpenAPI contract test passed once `docs/openapi.json` was regenerated, see below), including:
  - **12 delivery tests** through the api: play, view and download URLs whose tokens verify (claims, `sid`, `exp` = `expiresAt`); 3 h for a 2-hour video, 6 h cap; image variants; a poster; the download name with the real extension and a Main-given UTF-8 name; 404, 409 `ASSET_NOT_READY`, 422 `NOT_DELIVERABLE` (4 cases), 400, 503 `DELIVERY_NOT_CONFIGURED`; the block (24 h entry, the caller recorded), 403 without admin, 404, 503 `EDGE_DENY_LIST_NOT_CONFIGURED`
  - **the relocation** on PostgreSQL and MinIO: a dry run lists and moves nothing; `--apply` moves a document and an image to `outputs/{id}/file`, updates their rows and deletes the old objects; a second run moves nothing
  - the pipeline suites now expect `outputs/{id}/file`
- `npm run test:storage`: 34 of 34 pass.
- `npm run lint` (no warnings), Prettier, `tsc` (service and Worker), `npm run build`, `wrangler deploy --dry-run` (17.6 KiB) clean. `npm run openapi:check` up to date. `prisma migrate diff`: no drift (no schema change this phase).

### Problems found and fixed during the phase
- **`@cloudflare/vitest-pool-workers` is deprecated** (renamed `@cloudflare/vitest-plugin`) and every suite failed under Vitest 4.1 (`Cannot read properties of undefined (reading 'config')`). The renamed plugin runs on Vitest 5, which the Worker's own package now uses.
- **The service's `tsconfig.json` had no include or exclude**, so `tsc` compiled the Worker against Node types; the unit config's `**/*.spec.ts` would have reached it too. Both exclude `edge/`, as does `.dockerignore`.
- **The root `.gitignore` only ignores `/node_modules` at the root,** so the Worker has its own (`node_modules`, `.wrangler`, `.dev.vars`).
- **The committed `docs/openapi.json` went stale** after a late schema change (a file-name check moved from a regex to a refine for the linter); the contract test caught it. Regenerated, and the field's description now states the rule, since a refine doesn't show in OpenAPI.
- **Shell heredocs dropped backslashes** in two test inputs (a file name with `\`), which then passed for the wrong reason; rewritten with the editor.

### Known gaps
- **No run on a real Cloudflare zone yet.** The staging check in docs/delivery.md needs the account, the custom domain, the KV namespace and the R2 binding; `wrangler.jsonc` still has `REPLACE_*` values for staging and production.
- **Video stays off in production** until that check passes (ADR 021 rollout).
- **`npm run storage:relocate -- --apply` must run once per environment** before the edge serves documents and images published earlier.
- **Edge caches keep deleted content** (no purge, as decided): it's served only with a valid token, which isn't issued for deleted assets, and the deny list covers the first 24 h.
- **The deny list fails open** on a KV outage (logged). There is no unblock endpoint (delete the KV key).
- **The session endpoints still sign tokens for a blocked asset** (the edge refuses them); Main must stop issuing too.
- **The Worker has no logs or metrics pipeline yet** (Task 15: Logpush or Workers Analytics).
- **Blocks on deletion** come with Task 13 (the worker doesn't import `EdgeDenyListModule` yet).

### Open questions for Phase 13 (references, deletion and storage lifecycle)
The plan fixes: `attach`/`detach` from Main; automatic deletion of unattached ready assets after N days; delete → `deleting` → a background job deletes by prefix in batches → `deleted` + event, idempotent `202`; refusing an attached asset without `force`; storage lifecycle rules as per-provider config. Still open:
1. **References:** a flag (`attached`, as today) or a reference count? If Main can use one asset in several records (a copied course), `attach`/`detach` with Main's record id makes both idempotent and per record.
2. **Garbage collection:** which assets, after how long? Unattached `ready` assets N days after they became ready (7?); also `failed` and `expired` ones? Measured from creation, readiness or the last detach? A dry-run mode, or a cap per run?
3. **Deleting while processing:** cancel the running jobs and delete, refuse with 409 until processing ends, or let processing finish then delete?
4. **Order of deletion:** block at the edge first (deny list), then delete objects (originals and outputs), then `deleted` + `asset.deleted`. Keep the asset row as a tombstone (so `GET` answers `deleted` and the outbox event survives the cascade), and for how long?
5. **`force`:** who may use it: any internal token, or only `streaming:admin`?
6. **Storage lifecycle rules:** abort incomplete multipart uploads after how many days (1? 7?)? Cold storage for originals (R2 Infrequent Access / S3 IA after N days), or keep them hot?
7. **The test for "a never-attached asset is collected":** a short GC age in the test config, and the maintenance job run directly, as for the other jobs?

---

## Phase 13 — References, deletion and storage lifecycle

**Completed:** 2026-12-05 · **Plan task:** 13 · **Milestone:** M5 (Production-ready), started

### Answers that shaped this phase
- **References:** an `asset_references (assetId, refType, refId)` table, unique on all three, instead of the `attached` flag. `attach`/`detach` idempotent per record; attached = at least one reference. Attach allowed in every state but `deleting`/`deleted` (409 `ASSET_DELETED`). `lastDetachedAt` recorded.
- **GC (maintenance job, config):** unattached `ready`/`failed` assets where `max(readyAt or failedAt, lastDetachedAt)` is older than 7 days; `expired` assets tombstoned at once. Re-checked inside the transaction that moves the asset to `deleting`; a concurrent attach wins. Dry-run mode, **on by default for the first production week**. At most 500 per run.
- **Deleting while processing: cancel, then delete.** Any state but `deleting`/`deleted` → `deleting`; never back. Jobs check the status between steps and stop; FFmpeg gets the abort. The delete job waits until no processing job is running (timeout, then proceeds). `pending_upload`: abort the multipart upload.
- **Deletion order:** edge deny list → every object under the prefixes, in batches → child rows removed, `deleted`, `asset.deleted` (one transaction). Outbox rows don't cascade. Tombstone 90 days (≥ dead-event retention): `GET` says `deleted`, `DELETE` again the same 202; then purged (Task 14).
- **`force`:** an attached asset needs `force=true` and `streaming:admin`; without force 409 `ASSET_ATTACHED`.
- **Storage:** originals at `originals/{assetType}/{assetId}/source`. Lifecycle rules as per-provider config: abort multipart after 3 days; `originals/video/` to infrequent access after 30 days; retrieval fees on re-encode noted.

### Delivered
- **Migration `20261205140000_asset_references_and_deletion`** (hand-written; works on a non-empty table): `asset_references`; `assets.attached` dropped (any set flag kept as a `legacy` reference); `status_changed_at` (filled from `updated_at`, then NOT NULL) and `last_detached_at`; an index on `(status, status_changed_at)`; the outbox's foreign key to assets dropped.
- **Domain:** the transitions above, plus `expired → deleting` (one deletion path, see Decisions); `statusChangedAt` set on every status change; `AssetReference`; `isCollectable` (the GC rule); `AssetDeletedError` (`ASSET_DELETED`, permanent, 409) and `AssetAttachedError` (`ASSET_ATTACHED`, 409); `ObjectKeys.original(type, id)` and `originalsPrefix(type, id)`; `UploadSession.original` (the key the upload landed on).
- **Persistence:** `AssetRepository.lockById` (`SELECT … FOR UPDATE`), `findStatus`, `recordDetach`, `findCollectableIds`, `findIdsInStatus`; `AssetReferenceRepository`; `deleteByAsset` for outputs and jobs; `countRunningWork` (running jobs and video tasks).
- **Use cases** (src/module/asset/application/lifecycle): `AttachAsset`, `DetachAsset`, `RequestAssetDeletion` (API), `DeleteAsset` (the job), `CollectUnattachedAssets` (GC, also re-drives assets left `deleting`).
- **Cancellation:** `ProcessingCancellation` watches a job's asset every `PROCESSING_CANCEL_CHECK_INTERVAL` (10 s) and aborts its signal at `deleting`; the pipeline runner also checks before each step and in each commit; video tasks check at start. The job fails with `ASSET_DELETED` without touching the asset.
- **Every step reads the original from its upload session**, so pre-Task-13 originals keep working.
- **Maintenance consumer** (`MaintenanceJobConsumer`, worker): `asset.delete` and `assets.collect`; `ALERT` on a final failure. The worker now imports `EdgeDenyListModule`.
- **API:** `POST /assets/{id}/attach` and `/detach` with `{ refType, refId }` → `{ assetId, attached, referenceCount }`; `DELETE /assets/{id}` (`?force=true` needs `streaming:admin`) → 202 `{ assetId, status }`; the asset view gains `referenceCount`. No longer "planned". `docs/openapi.json` regenerated.
- **`npm run storage:relocate`** (was `outputs:relocate`): also moves originals of settled assets to `originals/{type}/{id}/source`.
- **Config:** `PROCESSING_CANCEL_CHECK_INTERVAL`, `ASSET_GC_MIN_AGE`, `ASSET_GC_DRY_RUN` (default **true**), `ASSET_GC_MAX_PER_RUN`, `ASSET_DELETE_WAIT_FOR_JOBS`, `ASSET_DELETE_RECHECK`, `ASSET_TOMBSTONE_RETENTION` (≥ `OUTBOX_DEAD_RETENTION`).
- **Docs:** ADR 024 (new); ADR 012 and 022 amended; **docs/storage-lifecycle.md** (R2 and S3 rules, the cost note, relocation); docs/job-queue.md (the maintenance queue); README §5.6, §6, §7.1, §11; plan Task 13; CLAUDE.md; .env.example.

### Decisions recorded
- ADR 024: references, GC, cancellation, deletion order, tombstones, `force`, the originals layout, lifecycle rules.
- Choices made within the answers:
  - **`expired → deleting` is allowed** (your list didn't name it), so GC's "tombstone expired assets at once" runs the same delete job as everything else; an expired asset just has nothing (or little) to delete.
  - **One `statusChangedAt` column** serves as readyAt / failedAt for GC and as "deleting since" for the delete job's wait.
  - **Attach and deletion lock the asset row** (`FOR UPDATE`), which makes "a concurrent attach wins" exact: whichever commits first decides, and the loser either skips the asset (GC) or gets 409 (attach).
  - **Cancellation polls the asset's status** (10 s) rather than a message bus: no new infrastructure, and the delete job's wait covers the delay.
  - **The delete job waits for running jobs and tasks** by deferring (no attempt used), so deletions never fail just because work is still stopping.
  - **The upload session's key is the source of truth for the original**; relocation moves only settled assets, so nothing in flight loses its file.
  - **The delete request aborts an open upload session at once**, so no completion can land while the job is pending.
  - **attach/detach take no Idempotency-Key**: they are idempotent by their natural key.
  - **GC re-drives assets left `deleting`** (a lost enqueue); a dry run changes nothing at all, re-drives included.
  - **The GC schedule is Task 14's**, with the other maintenance jobs and the single-runner lock.

### Verification
- `npm test`: **848 of 848** pass. New: the GC rule (age from the later of status and detach, attached never, expired at once, other states never); the full transition table (every state to `deleting`, never back); `statusChangedAt` only on status changes; `asset.deleted`; originals under their type; the cancellation watcher (aborts at `deleting` or a gone asset with `AssetDeletedError`, follows the job's own signal, survives a failed read, stops polling); the attach request (number or string ids, bad types and ids); config defaults and bounds (dry run on, tombstone ≥ dead events).
- `npm run test:int`: **271 of 271** pass, including **13 lifecycle tests** (worker and api runtimes, PostgreSQL, MinIO, BullMQ, FFmpeg):
  - **a never-attached ready asset is collected** after the (test) GC age; the delete job removes every object (originals at the old and new key, outputs), its outputs and jobs; the edge block is written; `GET` answers `deleted`
  - **`asset.deleted` is delivered after the child rows are gone**
  - young and attached assets stay; failed and expired ones are collected
  - **the dry run deletes nothing** (and logs each candidate); **the cap holds** (2 per run, the third next run)
  - **detach restarts the GC age; re-attaching in time keeps the asset**
  - **an attach between GC's query and its transaction wins**: the asset stays `ready`, with its reference
  - attach/detach idempotent per record (`812` and `"812"` are the same), 400 and 404
  - **an attached asset: 409 `ASSET_ATTACHED`; force without admin: 403; force with admin: 202**; attach to a deleting asset: 409 `ASSET_DELETED`; references removed
  - **every object deleted; a repeated DELETE answers 202 and changes nothing** (same version, one `asset.deleted`)
  - a pending multipart upload: the session aborted, no multipart upload left, completion refused
  - **a job still running: the delete job waits (touching nothing), then removes the segment the job uploaded late**; a job that never stops: proceeds after the configured wait
  - **a real 1080p video being transcoded: DELETE → its FFmpeg is stopped, no rendition finishes, the asset ends `deleted` with nothing left in storage**
  - the relocation also moves originals of settled assets and leaves a processing one for later
- `npm run test:storage`: 34 of 34; `npm run test:edge`: 95 of 95.
- `npm run lint` (no warnings), Prettier, `tsc`, `npm run build` clean; `npm run openapi:check` up to date; `prisma migrate diff`: no drift.

### Problems found and fixed during the phase
- **Prisma's own migration would have failed on a table with rows** (a new NOT NULL column without a value); hand-written with a backfill.
- **`ASSET_ATTACHED` and `ASSET_DELETED` answered 422** (unlisted domain codes default to it); mapped to 409.
- **A shell heredoc kept backslashes** in a template literal, which broke compilation; rewritten with the editor.

### Known gaps
- **GC and the tombstone purge aren't scheduled yet** (Task 14); deletions requested through the API run now.
- **The GC dry run must be switched off by hand** (`ASSET_GC_DRY_RUN=false`) after the first production week.
- **The lifecycle rules and `npm run storage:relocate -- --apply` are manual steps** per environment (docs/storage-lifecycle.md), not run here.
- **A delete job that fails for good** waits for the next GC run to be enqueued again (and for Task 14 to schedule GC). *(Closed in Phase 14: the lost-work reconciler re-drives it.)*
- **Cancellation can take up to the check interval** (10 s) plus FFmpeg's exit; the delete job's wait absorbs it.
- **No "unblock" or "undelete":** a deletion is final.

### Open questions for Phase 14 (maintenance and reconciliation jobs)
The plan fixes: scheduled jobs on the `maintenance` queue, one instance per job through a lock behind a `LockPort`; expired sessions, missed single-PUT uploads, lost processing jobs (decided from the database; a new `ProcessingJob` rather than the held id), stalled outbox events, orphan originals, temp disk; every job safe to run any time, intervals from config. Still open:
1. **Scheduling:** BullMQ repeatable jobs (Redis holds the schedule; one run per interval across workers), or a timer in each worker plus the lock? And the lock: PostgreSQL advisory lock or Redis?
2. **Intervals:** e.g. expired sessions every 5 min, missed uploads every 5 min, lost jobs every 5 min, GC hourly, tombstone and outbox purges daily, orphans daily, temp disk hourly. Different values?
3. **Lost jobs:** what counts as stuck: `queued` with no queue job for N min (5?), `processing` with no progress for how long (per pipeline: video longer)? How many re-enqueues before the asset fails (`PROCESSING_LOST`)?
4. **Missed uploads:** how old must an unconfirmed single-PUT session be before the job looks (e.g. 10 min, so Main's own complete call goes first)?
5. **Orphan objects:** grace period (e.g. 24 h after the object's last modified) and whether outputs without an asset row are swept too (tombstone purges leave none, but crashes might).
6. **Purges** wired now: idempotency records, inbox messages, sent (30 d) and dead (90 d) outbox events, tombstones (90 d). Any to keep longer, or export before deleting?
7. **The "flush Redis mid-processing" test:** in-process with `FLUSHDB` on the test Redis database, then run the reconcilers directly?

---

## Phase 14 — Maintenance and reconciliation jobs

**Completed:** 2026-12-05 · **Plan task:** 14 · **Milestone:** M5 (Production-ready), in progress

### Answers that shaped this phase
- **Scheduling and lock:** no BullMQ repeatable jobs (the schedule would vanish with a Redis flush). A timer in each worker (`@nestjs/schedule`) plus a lock; the winner runs the work directly. `LockPort` on a PostgreSQL lease table (`name`, `owner`, `leasedUntil`, `lastStartedAt`, `lastFinishedAt`, `lastResult`): conditional UPDATE when free or expired, renewed while running, released at the end. Deletion jobs stay on the `maintenance` queue.
- **Intervals (config, ±10 % jitter):** expired sessions, missed single-PUT uploads, lost jobs and the stalled-outbox alert every 5 min; GC and the temp-disk sweep hourly; orphan sweep and purges daily.
- **Lost jobs:** queued with no live queue job for 5 min; processing with no progress for 15 min (30 for video); deleting with no live deletion job for 15 min. A NEW `ProcessingJob`, inheriting completed checkpoints and renditions. At most 3 per asset, then `PROCESSING_LOST` (admin can retry).
- **Missed uploads:** pending single-PUT sessions older than 10 min and within the TTL; HEAD, then confirmUpload; 200 per run. Multipart never completed.
- **Orphans:** listed by asset folder (delimiter listing); orphaned when the row is missing, deleted or expired and the newest object is older than 24 h; both buckets; dry run and a cap. Old version folders left (future work).
- **Purges:** batches of 5,000; idempotency 24 h, inbox 7 d, sent events 30 d, dead events 90 d, tombstones 90 d; no export.

### Delivered
- **`LockPort`** (src/common/locks) and **`PrismaLeaseLock`** (`LocksModule`, worker): acquire / renew / release, each one statement on the database's clock. Migration `20261205150000_maintenance_leases` (the table, and `processing_jobs.recovery_count`).
- **`MaintenanceScheduler`** (src/module/maintenance): a timer per job registered with `SchedulerRegistry`, interval ± jitter; cluster jobs take the lease (and only if the job last started ≥ 80 % of an interval ago), renew it every third of `MAINTENANCE_LEASE` and stop if it's lost; local jobs (the temp-disk sweep) run on every worker; a failed run logs `ALERT` and keeps its schedule; `runOnce(name)` for tests and operators. `MaintenanceModule` composes the 11 jobs.
- **Reconcilers and sweeps** (src/module/asset/application/maintenance; `AssetReconciliationModule`): `RecoverLostWork`, `ConfirmMissedUploads`, `SweepOrphanObjects`, `PurgeTombstones`. Outbox: `CheckStalledOutbox`, `PurgeOutboxEvents`. The existing `ExpireUploadSessions`, `PurgeExpiredIdempotencyRecords`, `PurgeExpiredInboxMessages` and GC now scheduled.
- **Resuming lost work:** `ProcessingJob.replacing` (inherits checkpoints, counts recoveries), `ProcessingTask.inherited` (a finished rendition under the new job). The video fan-out step now enqueues only renditions not yet succeeded.
- **Ports:** `JobQueue.isLive` and `JobQueue.requeue` (removes a finished job with the same id first); `StoragePort.listFolders` (delimiter listing, with a contract test); `Workspaces.sweep` also removes this process's own unused workspaces.
- **Admin retry** (`POST /internal/v1/assets/{id}/retry`, `streaming:admin`): implemented (was 501). 409 `ASSET_NOT_FAILED` otherwise.
- GC's interim re-drive of `deleting` assets and the `assets.collect` queue job are gone (the reconciler and the scheduler do it).
- **Config:** `MAINTENANCE_*` (switch, jitter, lease, 8 intervals), `LOST_*`, `MISSED_UPLOAD_*`, `ORPHAN_*` (dry run on by default), `OUTBOX_STALLED_AFTER`, `PURGE_BATCH_SIZE`. The int env sets `MAINTENANCE_ENABLED=false`.
- **Docs:** ADR 025 (new); ADR 018 and 024 amended; **docs/maintenance.md** (jobs, reading `maintenance_leases`, alerts, dry runs, crashes, losing Redis); docs/job-queue.md; README §7.1 and §12; plan Task 14; CLAUDE.md; .env.example.

### Decisions recorded
- ADR 025: the scheduler and lease, the jobs and intervals, lost-work rules and recovery, missed uploads, orphans, purges.
- Choices made within the answers:
  - **A min gap on the lease** (80 % of the interval since the last start): without it, N workers' timers would run each job N times per interval, one after the other.
  - **"Processing" also needs nothing live in the queue** before it counts as lost: a job BullMQ still holds is BullMQ's to recover (stalled check, timeout), and a video waiting hours for disk is delayed there, so it's left alone. Replacing a live job would run the asset twice.
  - **A lost job's unfinished tasks fail with it (`JOB_LOST`)**, so a later deletion doesn't wait for "running" tasks that will never end.
  - **The fan-out step runs again for a resumed video** (its checkpoint isn't inherited), enqueuing only the renditions still missing.
  - **Deletions are re-driven with `requeue`**, which removes a finished job with the same id: a failed delete job is still held by Redis, so a plain enqueue would be a no-op.
  - **The admin retry starts from the beginning** (a fresh job, recovery count 0).
  - **The stalled-outbox alert counts due events nobody claims**, not events waiting for their next retry (those are Main being down, already visible as webhook retries).
  - **The orphan sweep's dry run is on by default**, like GC's.
  - **The temp-disk sweep runs on every worker** (no lease): each has its own disk.

### Verification
- `npm test`: **862 of 862** pass. New: the scheduler (lease-only runs and their recorded result; another instance skipped within the interval; local jobs on every instance; renewal, and a lost lease stopping the run; a failed run released and rescheduled; interval ± jitter, repeated until stopped); `ProcessingJob.replacing` (checkpoints kept but those redone, recovery count); config defaults and bounds.
- `npm run test:int`: **280 of 280** pass (the full run had 278: two older tests still expected the retry route to answer 501; updated and re-run), including **8 maintenance tests** (worker runtime, PostgreSQL, MinIO, BullMQ on the test Redis database, FFmpeg):
  - **two schedulers race for one job: exactly one runs it**; the lease row records its result; **a crashed holder's lease blocks the job until it expires, then another instance runs it**
  - **the timers keep firing after `FLUSHDB`**
  - **`FLUSHDB` mid-processing:** two queued documents, one mid-way (a step done, its job running) and a deletion all lose their queue jobs; one run of `recover-lost-work` replaces three jobs and re-drives the deletion; **every asset ends `ready` or `deleted`**; the interrupted one's new job kept the step done before
  - **a re-enqueued video resumes from its finished renditions:** after some renditions finish, the consumer stops and Redis is flushed; the new job keeps those renditions as they were (same start and end times), encodes only the rest, and the video becomes `ready`
  - **after 3 recoveries the 4th loss fails the asset with `PROCESSING_LOST`** (`asset.processing.failed` with its message, an `ALERT`); **the admin retry queues it again** with a fresh job
  - **a missed single-PUT upload is confirmed** after 10 min (a younger one isn't); **a multipart session is never completed, and expires**
  - **orphan folders** (no row, a pre-Task-13 folder, a deleted asset's leftovers) are kept while young, **reported in a dry run without deleting**, then deleted; a live asset's folder is untouched
  - **purges remove only rows past retention, in batches** (5 → 2 + 2 + 1): sent and dead events (a pending one is never purged), tombstones (a live asset kept), inbox messages, idempotency records
  - plus a contract test for `listFolders` (`npm run test:storage`: **35 of 35**)
- `npm run test:edge`: 95 of 95. `npm run lint` (no warnings), Prettier, `tsc`, `npm run build` clean; `npm run openapi:check` up to date; `prisma migrate diff`: no drift.

### Problems found and fixed during the phase
- **The FLUSHDB guard refused the test database:** Vite's `loadEnv` folds the process environment (which vitest points at the test Redis) into what it reads, so ".env's" URL looked like the test one. The guard reads `.env` itself now, and refuses database 0 too.
- **Repeated runs in a test were skipped by the lease's min gap** (correctly); tests clear the lease to stand in for "the next interval".
- **A test faked a completed validation step without what validation records** (`detectedContentType`), so publishing refused; the fake now matches what the step commits.
- **Two older tests expected the admin retry to answer 501** (planned); they now check its validation, 404 and scope.
- Shell heredocs mangled backslashes again (a regex, a template literal); fixed with the editor.

### Known gaps
- **Alerts are log lines** (`ALERT …`); metrics and alert rules come with Task 15.
- **Old version folders** (`outputs/{id}/v{n}/` below the current profile) aren't swept; there's no re-encode to a new profile yet.
- **The dry runs (GC, orphans) must be switched off by hand** after the first production week.
- **A video recovered more than once inherits renditions encoded by any earlier job**; if the encoding profile changed in between, the old renditions are reused (only a manual retry starts afresh).
- **`recover-lost-work` looks at 200 assets per status per run**; a larger backlog takes several runs.

### Open questions for Phase 15 (observability and operations)
The plan fixes: structured logs with `correlationId`, `assetId` and `jobId` on every line; metrics through a `MetricsPort` (queue depth and age, step duration, failures by `errorCode`, outbox lag, webhook failures, free disk); OpenTelemetry traces across the API, the job and the webhook; admin endpoints (retry, replay, job and step history); alerts as config or docs. Still open:
1. **Metrics backend:** Prometheus scrape (`/metrics` on each runtime; behind what auth?) or OpenTelemetry metrics pushed to a collector (OTLP)? Which one does the platform run?
2. **Tracing:** OTLP to which collector, which sampling rate (all in staging, e.g. 10 % in production), and which propagation header between Main and Streaming (W3C `traceparent`)? Should Main send it?
3. **Logs:** keep pino-style JSON to stdout for the platform to ship? Any field names it requires (`trace_id`, `service.name`)?
4. **Today's `ALERT` lines:** turn each into a metric plus a documented alert rule (Prometheus rules / your alerting tool), and keep the log line?
5. **Alert thresholds:** queue age (e.g. document > 10 min, video > 1 h), failure spike (e.g. > 5 % of jobs in 15 min), outbox lag (oldest due event > 10 min), dead events (> 0), free disk (< 20 %), stalled maintenance (a job not finished in 3 intervals)?
6. **Admin history endpoint:** `GET /internal/v1/admin/assets/{id}/history` (jobs, steps with times, tasks, attempts, errors, outbox events with delivery state)? Anything else an operator needs without SSH (e.g. the `maintenance_leases` view, re-running a maintenance job on demand)?
7. **Dashboards:** shipped as JSON (e.g. Grafana) in the repo, or only the alert rules?

---

## Phase 15 — Observability and operations

**Completed:** 2026-12-06 · **Plan task:** 15 · **Milestone:** M5 (Production-ready), in progress

### Answers that shaped this phase
- **Metrics:** the OpenTelemetry SDK behind `MetricsPort`; exporter by config, `prometheus` (default) or `otlp`. Prometheus: `/metrics` on each runtime's health port, never the API port, optional bearer token, network-restricted. An optional `observability` Compose profile (collector, Prometheus, Grafana, Jaeger), off by default.
- **Tracing:** OTLP to a collector; parent-based ratio sampler, 1.0 in staging and 0.1 in production; W3C `traceparent` (+ baggage), `X-Correlation-Id` kept. The trace rides in BullMQ job data and on outbox rows and goes out with the webhook: one upload = one connected trace from Main's request to the webhook.
- **Logs:** JSON to stdout with `trace_id`, `span_id`, `service.name`, `service.version`, `deployment.environment`, plus `correlationId`, `assetId`, `jobId` where known. Redact presigned URLs, delivery tokens, Authorization headers, webhook signatures, keys and secrets, each proven by a test.
- **Alerts:** every `ALERT` log line becomes a metric and a documented rule (log line kept); Prometheus rule YAML in ops/alerts, each `page` or `ticket` with a one-line runbook.
- **Thresholds:** queue wait document/image > 10 min, video > 1 h (ticket); failure spike > 5 % and ≥ 5 in 15 min, transient/lost only (page); outbox lag > 10 min (page); dead events > 0 (ticket); 401/403/404 ≥ 10 in 10 min (page); DLQ > 0 (ticket); `PROCESSING_LOST` > 0 (ticket); worker disk < 20 % (ticket), < 10 % (page); worker not ready 5 min (page); a maintenance job not finished within 3 intervals (ticket).
- **Admin endpoints** (`streaming:admin`, paginated, in OpenAPI, no raw SQL or Redis): asset history; assets by status and errorCode; maintenance status; maintenance run-now through the same lock with dryRun; queues; the outbox.
- **Dashboards:** one Grafana overview as JSON in the repo, auto-loaded by the local profile.

### Delivered
- **Telemetry ports** (src/common/telemetry): `Tracing` (`inSpan`, `currentCarrier`), `MetricsPort` (counters, histograms, observable gauges), the **metric catalog** (`metric-catalog.ts`: 22 metrics, their labels, runtimes and the label sets that start at 0), `ActiveTrace` (the logger's view of the current span).
- **`TelemetryModule.forRoot(runtime)`** (src/lib/telemetry, global, both runtimes): `OtelTracing` (W3C trace context + baggage, `ParentBasedSampler(TraceIdRatioBasedSampler)`, OTLP/HTTP when `OTEL_EXPORTER_OTLP_ENDPOINT` is set), `OtelMetrics` (Prometheus reader with no server of its own, or a periodic OTLP reader), `MetricsEndpoint` (`/metrics` with the optional bearer token). OpenTelemetry JS 3.x (`@opentelemetry/sdk-trace`, `sdk-metrics`, exporters 0.302).
- **`/metrics`:** the worker's health port (`MetricsController`, `WorkerMetricsModule`); the api's new **`API_HEALTH_PORT`** (3002, `ApiMetricsServer`, a plain HTTP server with `/metrics` only). `API_PORT` answers 404.
- **Trace propagation:** `TraceContextMiddleware` (api: server span continuing Main's `traceparent`, HTTP metrics by route template, `assetId` from the path); producer spans and `_trace` / `_correlationId` in BullMQ job data; consumer spans and a request context (`correlationId`, `assetId`, `jobId`) per job attempt; a span per pipeline step; outbox rows store `trace_parent` / `trace_state` (migration `20261205160000_observability`); the dispatcher sends each webhook in a client span and the webhook carries `traceparent` / `tracestate`. Maintenance runs are traces of their own.
- **Logs:** `ContextAwareLogger` adds the service, trace and context fields; **`redact.ts`** masks secrets by pattern and by configured value on every line, in JSON and text; Nest's `redact` option masks secret property names.
- **Metrics at their sources:** `ProcessingMetrics` (jobs by outcome, failures by errorCode and kind, step durations, recoveries, `PROCESSING_LOST`, disk give-ups); the dispatcher (deliveries, refusals); the delete job; the scheduler (runs, interval, last success from the new `maintenance_leases.last_succeeded_at`); gauges for queues (`JobQueue.stats`), the outbox (`OutboxStore.stats`), worker disk (`Workspaces.usage`), readiness (`streaming_ready`, cached 30 s), and the Cloudflare DLQ (`DeadLetterQueue` port, `CloudflareDeadLetterQueue` on the queue metrics API, polled every `CLOUDFLARE_DLQ_POLL_INTERVAL`).
- **Admin endpoints:** `GET /admin/assets/{id}/history`, `GET /admin/assets`, `GET /admin/outbox`, `GET /admin/maintenance`, `POST /admin/maintenance/{job}/run`, `GET /admin/queues` (keyset pages, `nextCursor`). Checkpoints now keep each step's start time. The `maintenance` queue consumer moved to the maintenance module and runs `maintenance.run` jobs through the scheduler (`runRequested`: the lease, without the 80 % gap); `MaintenanceCatalog` is shared with the api. New error codes `MAINTENANCE_JOB_NOT_FOUND` (404), `MAINTENANCE_JOB_RUNNING` (409), `DRY_RUN_NOT_SUPPORTED` (400), `QUEUE_UNAVAILABLE` (503).
- **ops/:** `alerts/streaming.rules.yml` (15 rules), `dashboards/streaming-overview.json` (22 panels in 7 rows), `otel-collector/config.yaml`, `prometheus/prometheus.yml`, Grafana provisioning. Compose profile `observability`; `npm run observability:up` / `:down`.
- **Config:** `API_HEALTH_PORT`, `SERVICE_VERSION`, `DEPLOYMENT_ENVIRONMENT`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_TRACES_SAMPLER_RATIO`, `METRICS_EXPORTER`, `METRICS_EXPORT_INTERVAL`, `METRICS_BEARER_TOKEN`, `CLOUDFLARE_DLQ_QUEUE_ID`, `CLOUDFLARE_DLQ_POLL_INTERVAL`, with startup checks (OTLP metrics need the endpoint; the DLQ needs the account and token; the health port differs from the API port). The int env sets `API_HEALTH_PORT=0`.
- **Docs:** ADR 026 (new); ADRs 015, 017, 020, 022, 025 amended; **docs/observability.md** (ports, config, queries, alerts with first steps, traces, logs, admin views, the local stack); docs/maintenance.md, webhooks.md (the `traceparent` header), object-events.md, processing.md, job-queue.md; README §7.1, §8, §9 (D16); plan Task 15; CLAUDE.md; .env.example; docs/openapi.json (6 new paths, nothing existing changed).

### Decisions recorded
- ADR 026: metrics (port, exporters, ports, catalog, what is measured where), tracing (propagation through the API, the queue, the outbox and the webhook), logs and redaction, alerts and thresholds, admin endpoints, dashboards and the local stack.
- Choices made within the answers:
  - **The api gets its own health port** (`API_HEALTH_PORT`, 3002) for `/metrics`: it had none, and `/metrics` must never be on the port Main calls. Its probes stay on `API_PORT` as before.
  - **Counters start at 0 for their known label sets**: otherwise the first `PROCESSING_LOST`, dead event or failed run would show as a new series at 1, with no `increase()`, and its alert would never fire. `streaming_processing_failures_total` keeps an open `error_code` label for detail; the alerts use `streaming_processing_jobs_total`, whose `failed_*` outcomes start at 0.
  - **A job counts once, where it ends in the database** (not in the queue consumer), so a video's tasks and finalize job don't double-count it. Lost jobs count as `failed_lost`.
  - **"Queue wait" is the oldest waiting job's age since it was added or last started**: BullMQ keeps no "waiting since", so a retried job counts from its previous attempt.
  - **Run-now goes through the `maintenance` queue to a worker** and takes the job's lease; the api refuses it (409) while the lease is held, and a worker that finds the lease taken meanwhile skips it. It ignores the schedule's 80 % gap, never the lease. Without `dryRun` the worker's own setting applies.
  - **"Not finished within 3 intervals" uses a new `last_succeeded_at`**, and a job that never succeeded counts from the worker's start, so a job that never runs still alerts.
  - **The rule for `ALERT` lines without a threshold in the answers** (disk give-ups, failed maintenance runs, failed deletions) is "any in the last hour", ticket.
  - **"Worker not ready" also fires when the worker can't be scraped** (`up == 0`): a dead worker reports nothing.
  - **Admin lists page by keyset on ULID ids** (newest first, `cursor` = the last id): stable while rows are added. Maintenance and queues are fixed catalogs, one page.
  - **The history pages processing jobs** (`limit`, `cursor`) and shows the first 100 references and the newest 100 events with their totals.
  - **Span error messages are redacted like logs.**
  - **Gauges answer within 3 s or are left out** of that scrape: a dependency that is down mustn't stop the rest.

### Verification
- `npm test`: **926 of 926** pass (64 new): the logger's fields and **every redaction case, in JSON and text** (presigned URL, delivery token in an edge path, Authorization header, bare bearer token, webhook signature, private key, configured secret, password in a connection URL, `*_SECRET=` pairs, object properties, error stacks; JSON stays valid; ordinary text and error codes untouched); the tracing adapter (continues a `traceparent`, nests, new trace for `null`, an unsampled trace still propagates, a sampled parent wins at ratio 0, redacted span errors); the metrics adapter (worker counters at 0 from startup, Prometheus names, histograms, a failing gauge left out, no worker series in the api, the bearer token); **the alert rules and the dashboard against the catalog** (known names only, severity and runbook on each rule, the agreed thresholds, every `ALERT` line covered, every metric on the dashboard).
- `npm run test:int`: **296 of 296** pass (16 new, `test/observability.int-spec.ts`, api + worker runtimes, PostgreSQL, MinIO, BullMQ, FFmpeg, a fake Main):
  - **a trace started in a fake Main request continues through the API, the queue job and the outbound webhook**: the job data, all three outbox rows and all three webhooks carry Main's trace id (each webhook from its own span) and its correlation id
  - **log lines of the job carry `trace_id`, `span_id`, `correlationId`, `assetId`, `jobId`** and the service fields; nothing in the logs holds the webhook secret, a presigned signature or a webhook signature
  - **the worker's `/metrics` shows every worker series** (but the DLQ gauge, which needs a DLQ, and the errorCode-labelled failures, which need a failure); **the api's `/metrics` on `API_HEALTH_PORT` shows exactly the api's series; `/metrics` on the API port is a 404**, with or without a token
  - **each admin endpoint answers 403 `INSUFFICIENT_SCOPE` without `streaming:admin`** and works with it; the history (jobs, step times, events with delivery state, no keys or URLs), status and errorCode filters, cursor pages, the outbox listing, the queues
  - **run-now respects the lock**: 409 while the lease is held and nothing enqueued; a queued run takes the lease on a worker (despite the schedule gap) and records its result and success; a run whose lease was taken meanwhile is skipped and leaves the holder untouched; `dryRun` passed to GC, refused for other jobs; unknown job 404
- `npm run test:storage` 35 of 35, `npm run test:edge` 95 of 95. `npm run lint` (no warnings), Prettier, `tsc`, `npm run build` clean; `npm run openapi:check` up to date (only additions); `prisma migrate diff`: no drift; `docker compose --profile observability config` valid.
- **Smoke test of the built runtimes:** worker `/metrics` on 3001 → 200; api `/metrics` on 3002 → 200 with `streaming_ready{runtime="api"}`; `/metrics` on 3000 → 404; JSON log lines carry `service.name`, `service.version`, `deployment.environment`.

### Problems found and fixed during the phase
- **OpenTelemetry peer versions:** the newest `@opentelemetry/api` (1.10) conflicts with `sdk-trace-base` 2.x; the 3.x set (`@opentelemetry/sdk-trace`, `sdk-metrics`, `core`, `resources` 3.1.2, exporters 0.302) agrees, pinned exactly.
- **Nest calls `printStackTrace` with `undefined`** for an error logged without a trace; the redacting override now passes non-strings through.
- **An empty `OTEL_EXPORTER_OTLP_ENDPOINT` is an invalid URL**; the int env leaves it unset.
- **The local MinIO healthcheck failed** (`mc ready local` with no `local` alias in a fresh container), so `npm run infra:up` stopped; the service now sets `MC_HOST_local`.
- Shell quoting turned backticks in a patch into command substitutions (the env schema's comments); fixed with the editor.

### Known gaps
- **No live check against a real collector, Prometheus or Grafana**: the compose profile's config is validated, and the rules and dashboard are checked against the catalog, but the stack wasn't started here.
- **The Cloudflare DLQ gauge is untested against Cloudflare** (no account in tests); it needs a token with Queues read.
- **The edge Worker has no logs or metrics pipeline** (Logpush or Workers Analytics): not in this phase's answers.
- **Queue wait of a retried job** includes its previous attempt (BullMQ has no "waiting since").
- **Outbox rows written before this release have no trace**; their webhooks start a new one.
- **Dead events alert until replayed or purged** (90 days): events Main rejected for good need a silence.

### Open questions for Phase 16 (end-to-end, failure testing and hardening)
The plan fixes: an E2E suite on Compose (MinIO, Postgres, Redis, a fake Main, a local edge-verifier stub) for video, document and image; failure scenarios (kill a worker mid-transcode, duplicate object events, flush Redis, Main down for an hour, a database restart mid-job, a token expiring during playback, an abandoned upload); the provider swap check against real R2 and S3; a security review; load tests. Still open:
1. **Where does the E2E suite run:** as a separate `npm run test:e2e` against the Compose stack with the api and worker as real processes (built images or `node dist`)? In CI on every PR, nightly, or by hand?
2. **The edge in E2E:** the local edge-verifier stub = the Cloudflare Worker under `wrangler dev` / workerd in front of MinIO, or a Node stub that applies the same token rules?
3. **Failure injection:** how far to go: kill -9 of the worker process, `docker compose restart postgres`, `FLUSHDB`, stopping the fake Main for an "hour" (with a shortened retry window), Toxiproxy-style network faults? Which ones must run in CI?
4. **The provider swap check** (real R2 and real S3): which accounts and buckets, who provides the credentials, and is it a manual release gate like the R2 events test?
5. **Load testing:** which targets (concurrent uploads, documents per minute, a 2 h 4K video, webhook throughput, API p95), which tool (k6?), and against which environment?
6. **Security review:** an automated part (dependency audit, a secrets scan, checks that every route needs a token and that no response holds a key or URL) plus a manual checklist? Any external pentest?
7. **The deferred items:** run the Task 12 real-Cloudflare staging check and the R2 events test in this phase, once the environment exists?

---

## Phase 16 — End-to-end, failure testing and hardening

**Completed:** 2026-12-07 · **Plan task:** 16 · **Milestone:** M5 (Production-ready), done; the real-Cloudflare checks are pending (below)

### Answers that shaped this phase
- **E2E suite:** `npm run test:e2e` against Compose with the api and the worker from the **built images**. Every PR a smoke run (one document + one ~10 s video); nightly and before each release every flow and every failure scenario; real R2 and Cloudflare by hand (`workflow_dispatch`). Short generated media.
- **The edge in E2E:** token verification and the path/scope rules in a small shared package, used by the Cloudflare Worker and by a thin Node edge stub (MinIO, S3 client). The Worker keeps its workerd suite; the real Worker + R2 is checked on staging.
- **Failure scenarios** (nightly, shortened TTLs and retry windows): kill the worker mid-transcode; restart PostgreSQL mid-job; FLUSHDB on Redis; Main down (delivered after recovery; dead + replay); duplicate object events; a token expiring during playback; an abandoned upload; a full disk; Toxiproxy resets mid-download and mid-upload. Expected outcomes and nightly results recorded here.
- **Provider check (amended):** no S3. R2 is the only production provider; MinIO the stand-in for local, CI and E2E. Nothing is run against real R2 or Cloudflare in this task: the code and tests stay ready, gated by credentials, skipped by default, with instructions.
- **Load testing:** k6, staging or local only, the first run a recorded baseline: create-upload + complete p95 at 50 req/s (target < 300 ms); documents per minute per worker and queue wait; one 2 h 1080p lecture and one 1 h 4K HDR source per worker size; 1,000 webhook events/min (outbox lag < 10 s); the edge cache hit rate and storage reads moved to the pending manual checks. A capacity sheet in docs/, the k6 scripts in ops/load/.
- **Security review:** on every PR a dependency audit (fail on high/critical), gitleaks, Trivy, a test that every route rejects unauthenticated calls (health excepted), a test that no response holds storage keys or credentials (presigned upload URLs short-lived and scoped to one upload). Worker hardening: non-root, read-only root filesystem except the temp volume, all capabilities dropped, egress limited. A manual checklist from README §8 per release. An external penetration test recommended before the public launch (not in this task).
- **Deferred items:** no staging set up here; a "Pending manual checks" list and a release checklist in this file; video stays off in production until they pass.

### Delivered
- **E2E stack** (`docker-compose.e2e.yml`, project `light-stream-e2e`): the api and the worker from the built images, run hardened (read-only root, no capabilities, uid 1000); their own PostgreSQL (`streaming_e2e_test`), Redis (db 15, prefix `streaming-e2e-test`), MinIO (`streaming-e2e-test-*` buckets) and a Toxiproxy between the worker and MinIO; `worker-small-disk` (a 64 MiB `/work`) for the disk scenario. Short windows in this stack only. Keys and secrets generated per run (`vitest.config.e2e.ts`), passed through the environment.
- **E2E harness** (test/e2e/support): the global setup (builds the images unless `E2E_BUILD=false`, migrates, creates buckets, removes the stack and saves every container's log to test-results/e2e); `useE2E()` per file: the fake Main (verifies every webhook; `/lms/playback-sessions` renews playback through Streaming), a fake Cloudflare Queues pull API, the Node edge stub; a client calling the API as Main (uploads single and multipart, sessions, admin history) that records every response; a small HLS player that renews on 403; Compose and Toxiproxy helpers; generated media (FFmpeg test sources, sharp, ZIP).
- **Suites:** `smoke` and `security` (PR tier, `npm run test:e2e:smoke`); `flows` (multipart video with every rendition and the poster, image with variants, ZIP with Main's download name, a disguised `.exe`, a deletion); nine failure scenarios in test/e2e/failures (`npm run test:e2e`).
- **`edge/shared`** (`streaming-edge-core`): token verification, routes, headers and the whole request handling (`handleDelivery`) behind storage, cache and deny-list interfaces. The Worker (`edge/cloudflare-worker/src/index.ts`) now plugs in R2, the Cache API and KV; **`edge/node-stub`** plugs in an S3 client (MinIO in E2E, R2 in the release check) and no cache; `npm run edge:stub` for local playback. Node tests of the shared code with the token vectors (`npm test`).
- **Security checks:** `test/security.int-spec.ts` (routes read from the Express router: 401 for no, malformed, Basic and expired tokens; 403 without `streaming:internal`; admin 403 without `streaming:admin`; routes = OpenAPI operations; presigned PUTs scoped and short-lived); `test/e2e/security.e2e-spec.ts` (every route with real assets, errors included, and every webhook scanned for buckets, keys, endpoints, presigned queries, credentials, secrets, DB/Redis URLs and stack traces); `.gitleaks.toml`.
- **CI** (`.github/workflows`): `ci.yml` gains `security` (npm audit for the service and the Worker, gitleaks over the history) and `images` (build both images with a daily OS-updates stamp, Trivy, `test:e2e:smoke`, artifacts); `nightly.yml` (01:30 UTC, `v*` tags, by hand: `test:e2e` with a result table, `scripts/ci/junit-summary.mjs`); `release-gate.yml` (by hand: the R2 contract suite, the R2 E2E flow, the R2 events test, the edge live check, from the `release-gate` environment).
- **Hardening:** the images run as uid 1000 (by number), the code is root's, npm and corepack are removed, the base's OS security updates applied; the worker has `WORKER_TEMP_DIR=/work`. The dependency layer is cached (lockfile + schema first). docs/security.md: runtime settings (Kubernetes example), the egress list.
- **Real Cloudflare, ready but not run:** `npm run test:e2e:r2` (`vitest.config.e2e-r2.ts`, `docker-compose.e2e.r2.yml`: the smoke suite with the api and the worker on R2, cleans up), `npm run test:edge-live` (test/edge.live-spec.ts: playback, cache HIT, range, expiry and renewal, tampering, the KV deny list through Streaming's own adapter), `ops/load/k6/edge-viewers.js`; docs/manual-checks.md.
- **Load testing:** `npm run load -- <scenario>` (`ops/load/run.ts`): the load stack (`ops/load/docker-compose.load.yml`: production timings, the worker limited to a size), k6 (`ops/load/k6/api-uploads.js`), a fake Main measuring webhook lag, document and video throughput through the API; generated sources (a 2 h lecture and a 1 h 4K HDR10, looped from a short chunk). docs/load-testing.md, docs/capacity.md.
- **Dependencies:** `cross-spawn` 7.1.2 (in range), `effect` overridden to 3.22.6 (the Prisma CLI pinned 3.20.0), `@nestjs/mau` and the unused `npm run deploy` removed. Prisma's generator gets an explicit `importFileExtension`.
- **Docs:** ADR 027 (new); ADR 023 amended (the shared package); docs/e2e.md, security.md, security-checklist.md, load-testing.md, capacity.md, manual-checks.md (new); delivery.md, storage-providers.md (R2 the only production provider); README §9 (D17), §12; plan Task 16 rewritten (no S3); CLAUDE.md; .env.example; .gitignore (test-results, ops/load/results).

### Decisions recorded
- ADR 027: the E2E suite and its tiers, the shared edge package and the Node stub, the failure scenarios, the provider check (R2 only), load testing, the security review and hardening, the real-Cloudflare checks as a manual gate.
- Choices made within the answers:
  - **The E2E stack is its own Compose project**, not the dev stack with test databases: restarting PostgreSQL or flushing Redis must never reach a developer's data.
  - **The edge stub runs in the test process**, not as a container: no extra image, and tests read what it answered (the token never appears in its log).
  - **The edge package holds the whole request handling**, not only the token and path rules: both edges then answer identically (status, headers, CORS, ranges); only storage, cache and deny list differ.
  - **Video gets 5 attempts in the E2E stack** (production: 3), so a test can remove a toxic before a rendition runs out.
  - **The webhook tests compare event types, not their order**: the dispatcher sends events of one asset concurrently and the contract promises no order (docs/webhooks.md); the E2E run showed `processing.started` arriving before `uploaded`.
  - **The dependency audit covers dev dependencies too** (fails on high/critical). Fixing it removed the unused `@nestjs/mau` (`npm run deploy`).
  - **The response scan checks presigned upload URLs rather than skipping them**: each expires within the TTL and names exactly its session's object.
  - **The worker's egress is wider than "storage, DB and Redis"**: Main's webhook URL (the dispatcher runs in the worker) and, when configured, the Cloudflare API and the collector (docs/security.md).
  - **"Worker sizes" for the local baseline** are Docker CPU and memory limits on one machine; staging repeats them on its real node types.

### Failure scenarios: expected outcomes
| Scenario | Expected outcome | Test |
|---|---|---|
| Worker killed (SIGKILL) mid-transcode, then restarted | Once the lock expires only the interrupted rendition runs again (attempts + 1); finished renditions keep their result; the asset becomes ready; Main gets one `completed` event | failures/worker-crash |
| PostgreSQL restarts mid-job | Readiness reports it and recovers; failed writes are a transient failure, retried; ready; Main gets all three events | failures/database-restart |
| FLUSHDB on Redis while one video encodes and one waits | The reconcilers replace every lost job, keeping finished renditions (`recoveryCount` ≥ 1); every asset (and documents and images uploaded after the flush) reaches `ready` | failures/redis-flush |
| Main down within the retry window | Events stay pending, attempts grow, and arrive (signed, verified) once Main is back | failures/main-down |
| Main down beyond the retry window | Events go dead; an admin replay delivers them with the same event ids | failures/main-down |
| Duplicate object events (same message id twice, then another id) and a late complete call | One processing job, one `asset.uploaded`; every message acknowledged; the late complete answers as before | failures/duplicate-object-events |
| The play token expires while the viewer pauses | The edge answers 403 `expired`; the player renews through Main and plays to the end; the token never appears in the edge's log | failures/token-expiry |
| An upload abandoned (multipart with one part; a single PUT never sent) | Both `expired` after the TTL; Main gets `asset.expired`; the multipart upload is aborted; nothing left in originals; a late complete is 409 | failures/abandoned-upload |
| A worker with a 64 MiB scratch disk and a ~30 MB source | The renditions wait (re-checked every 3 s) without using an attempt; the worker stays ready; a worker with room finishes, every rendition on attempt 1 | failures/disk-full |
| Storage connections cut mid-download (256 KiB) and mid-upload (64 KiB) | The attempt fails as transient (never as a broken file); once the network is back the retry succeeds; ready | failures/storage-faults |

### Pending manual checks (owner: you)
Ready to run, gated by credentials, skipped by default; how to run each: [docs/manual-checks.md](docs/manual-checks.md) (or the **Release gate** workflow). Nothing was set up or run against real R2 or Cloudflare in this phase.

**Setting up staging first** (added 2026-12-07): [docs/cloudflare-staging-setup.md](docs/cloudflare-staging-setup.md) lists every resource with its name and settings (buckets, CORS, lifecycle, queue + DLQ, event rule, KV, tokens, the Worker's domain); `.env.staging.example` every variable; `npm run staging:secrets` writes the generated secrets into the git-ignored `.env.staging` (never printed); `npm run staging:worker-secret` sets the Worker's `DELIVERY_KEYS` through wrangler's stdin; `npm run check:staging` verifies the whole setup without printing a secret.

**Test console** (added 2026-12-08): `npm run console` ([docs/console.md](docs/console.md), `tools/console/`) stands in for Main and the LMS front end until they exist: a page on `http://localhost:4200` uploads from the browser straight to R2 (single PUT or multipart), shows each asset's steps, tasks and events, plays HLS with hls.js (renewing the token on a 403), opens view/download links, attaches, detaches, retries and deletes, and lists every webhook with its signature checked. Its small Node server signs Main's service tokens with the staging private key (the browser never holds a token or secret), accepts only `localhost` hosts and its own origin, and runs the Node edge stub when `DELIVERY_BASE_URL` is local (no domain yet). Verified end to end on MinIO in Edge (single and multipart video uploads transcoded and played, image view, PDF download, delete, 13 webhooks verified); not yet run against real R2. `check:staging` skips the two Worker checks when `DELIVERY_BASE_URL` is local.

**Staging VM** (added 2026-12-08): [docs/oracle-staging.md](docs/oracle-staging.md) runs staging on one Oracle Cloud Always Free Arm VM (2 OCPUs, 12 GB; never production). `npm run staging:push` checks `.env.staging` against the env schema, uploads the code (git's file list, never `.env*`/`.keys`) and the env file over SSH stdin, builds the images on the VM, applies migrations with the new `migrate` Dockerfile target (Prisma CLI; never on boot) and starts `docker-compose.staging.yml`: api and worker hardened as in production, host network bound to `127.0.0.1`, PostgreSQL and Redis on loopback with passwords generated on the VM. `staging:tunnel` forwards the api to the laptop and webhooks back to the console; Main later gets a Cloudflare Tunnel (`cloudflared` profile). Verified on the laptop under Arm emulation: the worker and migrate images build for linux/arm64, FFmpeg 9.1 and the native modules (sharp, msgpackr-extract) run on aarch64 with a read-only root, and the migrate image applies all migrations to a throwaway PostgreSQL; the x86 api image still builds. Not yet run on a real VM.
1. **R2 events opt-in test** (Task 6): `npm run test:r2-events`.
2. **Real Cloudflare zone** (Task 12): Worker deploy (`wrangler deploy --env staging`), playback, cache hit, token expiry and renewal, deny list: `npm run test:edge-live`, then one playback through the LMS.
3. **R2 storage contract tests + one E2E flow against the real R2 bucket**: `npm run test:storage` (R2 env) and `npm run test:e2e:r2`.
4. **Load test items that need the real edge** (cache hit rate after warm-up, target > 95 %; storage reads): `ops/load/k6/edge-viewers.js`; record them in docs/capacity.md.

**The video pipeline stays OFF in production until these pass** (unchanged from Task 10, ADR 021).

### Release checklist
Every gate, for each production release:
1. **CI green on the release commit** (`ci.yml`): lint, unit, integration (with `security.int-spec`), build, `openapi:check`, migrations match the schema, the edge Worker suite; `security` (npm audit, gitleaks); `images` (Trivy on both images, the smoke E2E and the response scan).
2. **The full E2E suite green on the release commit**: the `nightly.yml` run of the `v*` tag (every flow and failure scenario).
3. **[docs/security-checklist.md](docs/security-checklist.md) ticked** for the release (or a written exception).
4. **Migrations applied** with `npm run db:migrate` before the new version starts (never on boot).
5. **The edge Worker deployed** to the environment with the current `DELIVERY_KEYS`, if its code or keys changed.
6. **Load baseline current**: re-run `npm run load` on staging when worker sizes, the encoding ladder or the pipelines change, and update docs/capacity.md.
7. **Main's side ready** for what the release needs (the "Work needed on Main's side" items, e.g. the token `scope` claim, webhook verification, `traceparent`).
8. **First production week:** GC and the orphan sweep in dry run (`ASSET_GC_DRY_RUN`, `ORPHAN_DRY_RUN`), logs reviewed before turning deletion on (Tasks 13, 14).
9. **Enabling video in production** (`PIPELINE_VIDEO_ENABLED=true`): only after the four pending manual checks above pass.
10. **Before the public launch:** an external penetration test of the whole platform (below).

### External penetration test
Recommended once for the whole platform (Main, Streaming and the edge) before the public launch, by an outside firm, with the staging environment and the security checklist as input. Not in scope for this task.

### Load baseline (local, first run)
Details and conditions: [docs/capacity.md](docs/capacity.md). One laptop (8 CPUs, 3.75 GB for Docker), every service on it; staging repeats these on its node types.

| Scenario | Result | Target |
|---|---|---|
| Create-upload + complete at 50 req/s (25 uploads/s, 3 min) | p95 701 / 1,045 ms (worker processing); 447 / 528 ms (worker stopped); medians 21–39 ms; 0 errors | p95 < 300 ms: **missed locally** |
| The same at 12 req/s (6 uploads/s, 5 min) | p95 54 / 56 ms | |
| Documents (300 × 2.1 MB PDF) | 529/min (2 CPU), 568/min (4 CPU); longest queue wait 11–12 s | baseline |
| Webhooks, ~1,000 events/min (5 min) | 1,073/min; lag p50 0.55 s, p95 1.0 s, max 2.8 s; none twice | lag < 10 s: met |
| 2 h 1080p lecture (2 and 4 CPUs), 1 h 4K HDR10 (4 CPUs) | running at the time of writing; the 1080p rendition encodes at ~1.07× real time on 2 CPUs; results in docs/capacity.md | baseline |
| Edge cache hit rate, R2 reads | pending (real edge) | > 95 % |

### Nightly results
The full tier (`npm run test:e2e`), recorded when it changes. CI's nightly runs will add rows once the workflows run on GitHub.

| Date | Where | Result | Notes |
|---|---|---|---|
| 2026-12-06 | local (Docker Desktop, Windows) | 15 of 19 | both smoke tests: `ECONNRESET` on the test host's connection (not seen since); two test bugs: MinIO lists in-progress multipart uploads only by exact key, and a missing wait for the third webhook. Re-running those files showed a third: a test expecting webhook order |
| 2026-12-06 | local | 19 of 19 | after the fixes |

### Verification
- `npm run test:e2e` (the full tier, built images, local Docker Desktop): **19 of 19** in 12 files (Nightly results, above), the PR tier (smoke + security) among them.
- `npm test`: **976 of 976** (50 new: the shared edge rules under Node with the token vectors and the handler with an in-memory bucket; the dispatcher's pacing (unchanged)). `npm run test:int`: **304 of 304** (8 new in `security.int-spec.ts`). `npm run test:edge`: 95 of 95 (the Worker on the shared package, unchanged tests). `npm run test:storage`: 35 of 35. `npm run test:e2e:r2`, `npm run test:edge-live` and `npm run test:r2-events` skip without credentials, as intended.
- `npm run lint` (no warnings, now also edge/shared, edge/node-stub, ops/load), Prettier, `tsc` (root and the Worker), `npm run build`, `wrangler deploy --dry-run` (the Worker bundles the shared package), `npm run openapi:check` (no API change), `prisma migrate diff` (no drift).
- `npm audit --audit-level=high`: 0 high or critical (2 low, `minimatch` in `@nestjs/cli`); the edge Worker: 0. gitleaks over the history with `.gitleaks.toml`: no leaks (the working tree's only finding is the git-ignored dev key in `.keys/`). Trivy on both rebuilt images: 0 fixable high or critical.
- **ffprobe and network faults:** a server that cuts or resets the connection after 4 KiB–400 KiB makes ffprobe fail with "Operation timed out" (Linux build in the worker image) or "Error number -138" (Windows): both classified as transient, never as a corrupt file. The Toxiproxy scenario hit the rendition downloads ("aborted") and uploads ("read ECONNRESET"): transient, retried.

### Problems found and fixed during the phase
- **A false webhook-lag reading:** the first webhook load runs showed minutes of lag and timeouts ("No response within 10000 ms"; every event delivered in the end, 41 twice). The cause was the load runner: it ran k6 synchronously, which froze its own event loop, where the fake Main lives, for the whole run. k6 now runs asynchronously. A dispatcher change made on the first reading (re-poll at once after a full batch) was reverted once the cause was clear; a unit test pins the dispatcher's pacing. Measured again: 5,400 events, 1,073/min, lag p95 1.0 s, none twice ([docs/capacity.md](docs/capacity.md)).
- **Dependency advisories:** the Prisma CLI, an optional peer of `@prisma/client` that npm keeps in the production tree, brought `effect` (high) and `cross-spawn` (critical) into the images: `cross-spawn` updated in range, `effect` overridden to 3.22.6 (the CLI still works: generate, migrate diff); `@nestjs/mau` (`tmp`, `undici`, high), behind the unused `npm run deploy`, removed.
- **Image scan:** Debian packages behind on security updates (libpam, libzstd, zlib) and npm's own bundled `tar`: the runtime stage now applies the updates and removes npm and corepack.
- **The image's Prisma client imported `.ts` files**: with the dependency layer cached (lockfile and schema copied first), `prisma generate` ran without a `tsconfig.json` and chose `.ts` extensions; the generator now sets `importFileExtension = "js"` explicitly.
- **gitleaks** flagged test fixtures and the NestJS starter README's badge token in the first commit: allowlisted by exact value, file or commit (`.gitleaks.toml`).
- **Windows reserves port ranges** above 49152 (Hyper-V): the E2E host ports moved to 43000–48474.
- **Tests that assumed an order of webhooks**: the dispatcher sends one asset's events concurrently and the contract promises no order (`processing.started` arrived before `uploaded`); the tests compare event types as sets.
- **MinIO lists in-progress multipart uploads only for an exact key**: the abandoned-upload test checks the upload by its key and upload id (`ListParts`).
- **The route enumeration** saw Nest's middleware mounts (every HTTP verb on `/internal` and `/health/*`) as routes: only single-method routes are endpoints.
- **MinIO's dev secret equals its key id**, which every presigned URL carries in `X-Amz-Credential` by design: the scan takes the key id out before looking for the secret.
- **Load runner:** k6 exits 99 when a target is missed (kept as a result: the first run is a baseline); its token key id now matches the E2E client's.
- Shell quoting (backticks, backslashes, `$'` in replacement strings) damaged several patches (the Dockerfile, a test helper, a doc line, the gitleaks config); each was caught and redone with the editor.

### Known gaps
- **Real Cloudflare not exercised** (the pending manual checks above): R2, the Queue, the deployed Worker on a zone, the edge cache.
- **The CI workflows have not run on GitHub yet** (nothing was pushed): the `security` and `images` jobs, `nightly.yml` and `release-gate.yml` were checked locally piece by piece (gitleaks, Trivy, the E2E suite, the audits), not as workflows. The first run may need small fixes (action versions, the GHA cache, `host-gateway` on the runner).
- **The load baseline comes from one laptop** (everything on 8 shared CPUs, no network between services): staging must repeat it on its node types before production is sized. The API's p95 at 50 req/s misses the 300 ms target here (0.45–1.0 s; medians 20–40 ms), even with the worker stopped: measure and profile it on staging.
- **One unexplained flake:** in the first full E2E run, both smoke tests failed with `ECONNRESET` on the test process's connection to Docker's published port (Windows); not seen in the two full runs since. Watch the nightly results.
- **Egress limits are documented, not enforced** in the E2E stack (the fakes on the host need `host.docker.internal`); Kubernetes manifests are not in the repo (examples in docs/security.md).
- **Faults are injected between the worker and storage only** (Toxiproxy); the api's storage calls and the DB and Redis connections are covered by the restart and flush scenarios, not by partial network faults.
- **The edge stub has no cache**: cache behaviour is tested in workerd (Miniflare) and by the live check.

### Open questions (after the plan)
1. **Staging:** when is it set up (Cloudflare zone, R2 buckets, Queue, KV, the Worker), and who fills the `release-gate` environment's secrets?
2. **Production worker sizes:** which node types, given the capacity sheet; one video per worker, or more on bigger nodes (`JOB_VIDEO_CONCURRENCY`)?
3. **Nightly results:** keep recording them in this file, or rely on the workflow's artifacts and summaries?
4. **The penetration test:** which vendor, and when, relative to the public launch?

---

## Work needed on Main's side

Things the Main (.NET) team must do for the integration. This list grows with each phase.

### From Phase 4: service authentication and the API contract
1. **Generate the production keypair.**
   - One Ed25519 keypair per environment (staging, production), each with a `kid` such as `main-2026-11`. For example: `openssl genpkey -algorithm ed25519 -out main-2026-11.pem`, then `openssl pkey -in main-2026-11.pem -pubout`.
   - Keep the private key in Main's secret store only.
   - Give Streaming the **public** key and the `kid`, for `SERVICE_AUTH_CURRENT_KID` and `SERVICE_AUTH_CURRENT_PUBLIC_KEY`.
2. **Sign service tokens** for every call to `/internal/v1`:
   - header `{ "alg": "EdDSA", "typ": "JWT", "kid": "<kid>" }`
   - claims `iss = course-academy-main`, `aud = streaming-service`, `sub = main-app`, `iat = now`, `exp = iat + 300`
   - send as `Authorization: Bearer <token>`
   - reuse one token until about a minute before `exp`; don't sign one per request
   - on `401 SERVICE_TOKEN_EXPIRED`, sign a new token and retry once
3. **Keep clocks in sync (NTP).** Tolerance is 30 seconds.
4. **Send an `Idempotency-Key`** (1–255 printable ASCII characters, e.g. a UUID) on every create request, and reuse the same key when retrying that request.
   - `409 IDEMPOTENCY_KEY_IN_USE`: wait for `Retry-After`, then retry with the same key.
   - `422 IDEMPOTENCY_KEY_REUSED`: a bug in Main; the key was used for a different request.
   - A response with `Idempotent-Replayed: true` is the original result.
5. **Send `X-Correlation-Id`** (`[A-Za-z0-9._:-]`, at most 128 characters) to trace a call through Streaming. It's echoed on every response and in every error body.
6. **Generate the typed client from `docs/openapi.json`.** For example, NSwag or Kiota for .NET, keyed by `operationId`.
   - Regenerate whenever the file changes in a Streaming pull request; those diffs are the contract review.
   - Operations marked `x-implementation-status: planned` answer `501` until their phase ships.
7. **Rotate keys** as in `docs/service-auth.md`:
   1. Streaming deploys the new key as current and the old one as previous.
   2. Main switches to signing with the new key.
   3. Streaming drops the old key.

### From Phase 5: uploads
1. **Create the upload, then hand the instructions to the browser unchanged.** `POST /internal/v1/uploads` with a new `Idempotency-Key` per file. Keep the `assetId` and `uploadId`.
   - On a timeout or 5xx, **retry with the same key**. You get the same asset and session, never a second one.
   - `422 UPLOAD_TOO_LARGE` / `CONTENT_TYPE_NOT_ALLOWED`: `details` give the limit or the allowed types. Main's own policy should already refuse these earlier.
2. **Pass presigned URLs through and nothing else.** Don't store them, parse them or proxy them. They point at the storage provider's own endpoint, and the browser PUTs there directly.
3. **Single PUT** (`upload.mode = "single"`): the browser sends exactly the returned `headers`, and a body of exactly the declared size.
   - URLs live 1 h. If one expired, get a fresh one with `POST /uploads/{uploadId}/url`. A replayed create response may carry an expired URL.
4. **Multipart** (`upload.mode = "multipart"`): the browser cuts the file into `partCount` parts of `partSizeBytes` (the last one smaller).
   - Get part URLs in batches of up to 20 with `POST /uploads/{uploadId}/parts`, as they're needed.
   - Re-uploading a part replaces it. The browser doesn't need to keep ETags.
5. **Call complete when the browser says it's done**: `POST /uploads/{uploadId}/complete`, no body. This is **required for both modes**. Without it, the upload is abandoned after 24 h.
   - `200`: the asset is `queued`. Calling it again is safe and returns the same result.
   - `409 INCOMPLETE_UPLOAD`: `details.missingPartNumbers` lists what storage lacks. The browser uploads those parts, then Main calls complete again.
   - `422 UPLOAD_SIZE_MISMATCH`: storage holds another size than declared (`details.partNumber` for multipart). Re-upload that part, or the file, then complete again.
   - `409 UPLOAD_EXPIRED`: the 24 h session is over. Start a new upload; the old asset becomes `expired` (a webhook comes in Task 11).
6. **Tell users an unfinished upload doesn't resume** after the session expires. They upload again.
7. **Regenerate the typed client.** The upload operations are no longer `planned`, `renewUploadUrl` is new, and each operation lists its error codes.

### From Phase 7: processing jobs
1. **A 5xx from `POST /uploads/{uploadId}/complete` is safe to retry, with the same call.** The upload may already be confirmed, and processing just couldn't be queued (Redis unavailable). The retry queues it and answers `200`.
2. **New `errorCode`s on failed assets** (visible on the asset now, in webhooks from Task 11):
   - `PROCESSING_TIMEOUT`: processing ran past its time limit on every attempt.
   - `PROCESSING_INTERRUPTED`: the workers processing it kept stopping.
   - `PROCESSING_FAILED`: an unexpected error on every attempt.
   - Pipeline-specific codes (e.g. `UNSUPPORTED_FILE_TYPE`) come in Task 8.

   Treat any of them as "failed, may be retried by an admin".

### From Phase 8: validation and metadata
1. **Regenerate the typed client.** The asset view has a new field, `detectedContentType`, and the output kinds `file` and `image_original` are new. Both changes are additive.
2. **Trust `detectedContentType`, not the type the browser declared.** A file uploaded as `photo.jpg` that is really a PNG is an `image/png` asset, delivered as PNG.
3. **New `errorCode`s on failed assets.** All of them fail at once, without retries: the user has to upload a different file.

   | Code | Tell the user |
   |---|---|
   | `TYPE_NOT_ALLOWED` | This kind of file isn't accepted here (e.g. an executable renamed to `.pdf`) |
   | `UNSUPPORTED_FILE_TYPE` | The file isn't a format we recognise |
   | `MACRO_ENABLED_DOCUMENT` | Documents with macros aren't accepted; save without macros (`.docx`, not `.docm`) |
   | `CORRUPT_FILE` | The file is damaged |
   | `IMAGE_DIMENSIONS_TOO_LARGE` | The image is too large (over 50 megapixels) |
   | `FILE_TOO_LARGE` / `SIZE_MISMATCH` | The upload doesn't match what was sent; upload again |

4. **`file` uploads now take an allowlist:** ZIP, CSV, TXT, XLSX, JSON. Other declared types are refused at creation with `422 CONTENT_TYPE_NOT_ALLOWED`. Send the canonical type (`application/zip`, not Windows' `application/x-zip-compressed`).

### From Phase 9: video transcoding
1. **Video assets still wait** (`queued`) in production. Their processing is switched on with Task 10, when they can become `ready` and playable.
2. **New `errorCode`s on failed videos:**

   | Code | Meaning for the user |
   |---|---|
   | `DURATION_TOO_LONG` | The video is longer than 6 hours |
   | `RESOLUTION_TOO_HIGH` | The video is above 4K; export it at 4K or lower |
   | `CORRUPT_FILE` | The video can't be read, or has no picture |
   | `INSUFFICIENT_WORKER_DISK` | Our side: processing capacity ran out. Retry later; not the user's fault |
   | `TRANSCODE_STALLED` | Our side, after retries: encoding kept stalling. Retry later |

   The first three are the file's fault: no retry helps, the user must upload a different file.
3. **Video metadata on the asset** (informational):
   - `durationSeconds`, `width`/`height` as displayed, `frameRate`, `hdr`
   - once transcoded, `renditions` (name, size, bitrates) and `audioTrack`

   The playable outputs arrive in Task 10.

### From Phase 10: HLS packaging and thumbnails
1. **Video still waits in production.** Video assets are accepted and stay `queued` until video is switched on, after Task 12 and a manual end-to-end playback check. In test environments they reach `ready`.
2. **The `ready` event** (`asset.processing.completed`) has a `data` object for videos:
   - `durationSeconds`, `width`, `height` (the top rendition), `profileVersion`
   - `renditions`: `[{ name, width, height, averageBitrate, peakBitrate }]`
   - `hasAudio`, `hasPoster`, `hasThumbnailStrip`

   It holds **no URLs or keys**: Main builds playback URLs from `assetId` (the URL scheme and tokens come in Task 12). Webhook delivery itself comes in Task 11.
3. **What a player gets** (from Task 12, through the token path):
   - `master.m3u8`: HLS, fMP4, every URI relative
   - `poster.jpg` when `hasPoster`
   - `thumbs/thumbnails.vtt` when `hasThumbnailStrip`, a WebVTT whose cues point to sprite sheets with `#xywh=` (the format video.js, Plyr and Shaka read for scrubbing previews)
4. **Regenerate the typed client.** The asset view's output `kind` enum lists `thumbnail_sheet` and `thumbnail_vtt` in place of `thumbnail_strip`. That value was never sent, so no stored data changes.

### From Phase 11: webhooks and scopes
Full receiver guide: `docs/webhooks.md`.
1. **Add a `scope` claim to every service token — ship it with this release.** `"scope": "streaming:internal"` on normal calls. Without it, every call to `/internal/v1` gets `403 INSUFFICIENT_SCOPE`.
2. **Mint admin-scoped tokens only from admin backend paths.** `streaming:admin` (e.g. `"streaming:internal streaming:admin"` when both are needed) is only for the admin replay (`POST /internal/v1/admin/events/replay`) and the coming admin retry. Never from the code that serves ordinary course traffic.
3. **Expose one webhook endpoint per environment** and give Streaming its URL (https). All six event types arrive there: `asset.uploaded`, `asset.processing.started`, `asset.processing.completed`, `asset.processing.failed`, `asset.expired`, `asset.deleted`.
4. **Create the webhook secret:** at least 32 random bytes (`openssl rand -base64 32`) with a key id, per environment, in Main's secret store and Streaming's (`WEBHOOK_SIGNING_KEY_ID`, `WEBHOOK_SIGNING_SECRET`). Never in git.
5. **Verify the signature over the RAW body, before parsing:**
   - look the secret up by `X-Streaming-Key-Id` in a set: the current key and, during a rotation, the previous one
   - reject a `X-Streaming-Timestamp` more than 5 min from Main's clock
   - compare `v1=` + hex HMAC-SHA256(secret, `${timestamp}.${rawBody}`) in constant time
   - answer `401` when any check fails
6. **Dedupe by `eventId`** (keep ids at least 30 days), and **apply an event only if its `assetVersion` is newer** than the one stored for the asset. Events can arrive more than once and in any order; versions have gaps.
7. **Answer `2xx` only after the event is safely recorded.** Answer `400`/`410`/`422` only for events Main will never accept: they are not retried. Anything else is retried for 24 h (`429`/`503` with `Retry-After` are honoured).
8. **Rotate the webhook key** in this order: Main adds the new key to its accepted set → Streaming switches → Main removes the old key after 24 h.
9. **No progress events.** For a progress bar, poll `GET /internal/v1/assets/{assetId}`.
10. **`asset.processing.failed` carries `errorMessage`,** a fixed sentence per `errorCode`, safe to log or show.
11. **Regenerate the typed client:** `replayEvents` is new, and every operation documents `403`.

### From Phase 12: delivery tokens and the edge
Full guide: `docs/delivery.md`; the token spec: ADR 023 §1; test vectors: `docs/delivery-token-vectors.json`.
1. **Sign play, view and download tokens locally**, with the published spec, only for `ready` assets. Check the implementation against every case in the vectors file (signing and verification). Never put a user id, email or name in a token; `sid` is an optional random session id only Main can map to a user.
2. **Use the delivery key set of the environment**, separate from the webhook secret and the service-token keys. Sign with the current `kid` only. Rotation: the edge gets the new key → Main and Streaming switch to it → the old key is removed from the edge after 24 h.
3. **Store from the ready event** (`asset.processing.completed`) what the URLs need:
   - videos: `profileVersion` (in the play URL) and `durationSeconds` (the play token lives duration + 1 h, 1–6 h), `hasPoster`
   - images: `variants` (`name` → `images/{name}.webp`)
   - documents, files, images: `contentType`, for the download name's extension
4. **Build the URLs** as in docs/delivery.md: `/play/{assetId}/v{pv}/{token}/master.m3u8`, `/view/{assetId}/{token}/file` (or `images/{name}.webp`, `v{pv}/poster.jpg`), `/download/{assetId}/{token}/{fileName}`.
5. **Append the original file name to download URLs** (percent-encoded, with the extension of the real type: `notes.pdf` that is a DOCX → `notes.docx`). It only sets the saved file name.
6. **Lifetimes:** play = duration + 1 h (1–6 h), view 24 h, download 1 h. The edge refuses tokens expiring more than 24 h ahead.
7. **Player renewal:** on a 403 from the edge (`{"error":"expired"}`), the player asks Main for a new URL and resumes.
8. **Use the fallback endpoints until local signing is ready:** `POST /internal/v1/playback-sessions`, `/view-sessions`, `/download-sessions` (`{ assetId, sessionId?, fileName? }`) return the full URL and `expiresAt`. Errors: 404, 409 `ASSET_NOT_READY`, 422 `NOT_DELIVERABLE`, 503 `DELIVERY_NOT_CONFIGURED`.
9. **To take an asset down at once**, an admin backend calls `POST /internal/v1/admin/assets/{assetId}/block` (scope `streaming:admin`), and Main stops issuing tokens for it. There is no user-level revocation: stop issuing tokens to that user.
10. **Give Streaming the LMS front-end origins** per environment (for the edge's CORS list).
11. **Regenerate the typed client:** the three session operations and `blockAsset` are new.

### From Phase 13: references and deletion
1. **Attach every record that uses an asset:** `POST /internal/v1/assets/{assetId}/attach` with `{ "refType": "section_video", "refId": 812 }` when the record is saved with it; **detach** (same body, `/detach`) when the record stops using it or is deleted. Both are idempotent per record: retrying is always safe.
2. **An asset nobody attaches is deleted 7 days after it is ready or failed** (or after its last detach). Attach before then; Main's own failed saves are cleaned up this way.
3. **Delete** with `DELETE /internal/v1/assets/{assetId}` → `202 { status: "deleting" }`; `asset.deleted` follows. Repeat it freely: the same 202.
   - `409 ASSET_ATTACHED`: still attached. Detach first, or (admin backend only) `?force=true` with a `streaming:admin` token.
   - `409 ASSET_DELETED` on attach: the asset is being deleted or is gone; don't reference it.
4. **Treat `asset.deleted` as final:** stop showing the asset and stop signing delivery tokens for it.
5. **`GET` of a deleted asset answers `status: "deleted"` for 90 days, then 404.**
6. **Regenerate the typed client:** attach, detach and delete are implemented (no longer `planned`); the asset view has `referenceCount`.

### From Phase 14: maintenance and reconciliation
1. **New `errorCode` on failed assets: `PROCESSING_LOST`** — processing was lost (e.g. the queue was flushed) more than 3 times; not the user's fault. An admin backend can retry it.
2. **Admin retry is implemented:** `POST /internal/v1/assets/{assetId}/retry` with a `streaming:admin` token → `202 { status: "queued" }`; the asset is processed again from the start. `409 ASSET_NOT_FAILED` unless the asset is `failed`.
3. **Single-PUT uploads are confirmed even if Main's complete call is lost** (after about 10 min); Main still sees the normal `asset.uploaded` and processing events. Multipart uploads still need the complete call.
4. **Tombstones are purged after 90 days:** `GET` of a deleted asset then answers 404.
5. **Regenerate the typed client:** `retryAsset` is implemented (no longer `planned`).

### From Phase 15: observability
1. **Enable OpenTelemetry in Main** so its `HttpClient` sends W3C `traceparent` (and `tracestate`) to Streaming on every `/internal/v1` call (.NET: `OpenTelemetry.Instrumentation.Http`, W3C propagation is the default). **Keep sending `X-Correlation-Id`**: both travel together.
2. **Continue the trace from the webhook's `traceparent`** when handling a Streaming event (extract it with the W3C propagator and start the handler's span as its child). Its trace id is the one Main sent with the call that started the work (e.g. the upload's complete call), so one upload is one trace from Main's request to Main's webhook handler. Events written before this release have none.
3. **Sampling:** Streaming follows Main's decision for traces Main starts (parent-based); for its own it keeps 10 % in production. Sample at least as much on Main's side as you want to see end to end.
4. **New admin endpoints** for Main's admin backend (tokens with `streaming:admin`): asset history, assets by status and errorCode, queues, outbox, maintenance status and run-now (docs/observability.md). **Regenerate the typed client:** 6 new operations, nothing existing changed.
5. **`X-Correlation-Id` on processing webhooks** is now Main's id from the call that started the work (it was the event id for events a worker step wrote).

### From Phase 16: end-to-end tests and hardening
1. **Webhooks arrive out of order, and a request that times out is sent again** even if Main processed it. The E2E suite saw one asset's `processing.started` arrive before its `uploaded`; a load run in which the fake Main stalled saw 41 events delivered twice. Apply events by `assetVersion` and drop repeated `eventId`s, as docs/webhooks.md says; Streaming will not order them.
2. **The LMS player must renew on 403 `expired`** through Main and continue from the same position. The E2E suite proves Streaming's side (the edge refuses, a fresh session plays on); the player's part is Main's.
3. **The penetration test covers the whole platform** (Main, Streaming, the edge): plan it together before the public launch.
4. **Video in production waits for the real-Cloudflare checks** (PROJECT.md, pending manual checks): until then video uploads are accepted and wait in their queue.
