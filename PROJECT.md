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
| 10 | Task 10 — HLS packaging and thumbnails | Next |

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
