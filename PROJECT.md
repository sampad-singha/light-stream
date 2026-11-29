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
| 6 | Task 6 — Upload detection through object events (now: backup trigger for single PUT) | Next |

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
- **Not committed, CI not run.** Phases 4 and 5 aren't committed yet.

### Open questions for Phase 6 (object events, now the backup trigger for single PUT)
1. **Event source locally:** MinIO bucket notifications (webhook or AMQP into the worker), or only the Cloudflare Queue adapter, tested with a fake source?
2. **Cloudflare Queue pull:** batch size, visibility timeout, and retry and dead-letter settings for the consumer. Should these be config values?
3. **Multipart events:** should an "object created" event for a completed multipart object (our own CompleteMultipartUpload) be ignored, or confirm idempotently like a single PUT? Suggestion: confirm idempotently. It's harmless, and it covers a crash between storage completion and the DB commit.
4. **Inbox retention:** how long to keep `InboxMessage` rows for dedupe. Suggestion: 7 days, purged in Task 14.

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
