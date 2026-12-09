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
- Pipeline handlers get an `AbortSignal` (timeout, shutdown): pass it to every child process,
  stream and request, so a timeout really stops the work (ADR 018)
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
- FFmpeg must be installed for the worker and the integration tests (`winget install ffmpeg`;
  never bundled through npm). Images: `docker build --target api|worker .` (docs/processing.md)
- `npm run start:api:dev` / `npm run start:worker:dev` — the two runtimes
- `npm test` (unit), `npm run lint`, `npm run build`
- `npm run test:int` (needs infra up) runs on TEST_DATABASE_URL, a separate `_test` database
  that is auto-created, migrated once, and truncated between tests, and on separate
  `TEST_STORAGE_*` buckets, and a separate Redis database (`TEST_REDIS_URL`, default
  `REDIS_URL` db 15) with queue prefix `streaming-test`. Never the dev database, buckets or queues.
- The video test suite also plays HLS in a branded Chrome or Edge (hls.js + playwright-core;
  `PLAYBACK_BROWSER_CHANNEL` picks one; Playwright's own Chromium can't play H.264)
- Pipelines are switched per type: `PIPELINE_{VIDEO,DOCUMENT,IMAGE,FILE}_ENABLED`. Video is off
  by default and stays off in production until the pending real-Cloudflare checks pass
  (ADR 021, ADR 027; PROJECT.md release checklist); tests that need it override
  `PipelineSettings`, or pass `PIPELINE_VIDEO_ENABLED=true` to a spawned worker
- Webhooks to Main go only through the outbox (written in the change's transaction) and the
  worker's dispatcher; `WEBHOOK_URL` unset = nothing sent. Tests run it only against their fake
  Main (`WEBHOOK_DISPATCHER_ENABLED=false` in the int env). Never put a signing secret in git
  (docs/webhooks.md, ADR 022)
- The edge verifier is its own package, `edge/cloudflare-worker/` (Cloudflare Worker, Vitest 5 in
  workerd): `npm run test:edge` (after `npm ci --prefix edge/cloudflare-worker`). Deployed by hand
  with `wrangler deploy --env …` (docs/delivery.md), never from CI. Its rules (tokens, paths,
  request handling) live in `edge/shared`, also used by the Node edge stub (`edge/node-stub`,
  `npm run edge:stub`): change them there, never in one edge only (ADR 027)
- Delivery tokens follow ADR 023 §1; any change to the format or the edge paths regenerates
  `docs/delivery-token-vectors.json` (`npm run delivery:vectors`), which both test suites check.
  Edge paths map to keys from object-keys.ts only. Tests never write to a real KV deny list
  (`EDGE_DENY_LIST=none` in the int env)
- Deletion and GC (ADR 024): long-running work watches its asset with `ProcessingCancellation`
  and stops at `deleting` (`AssetDeletedError`, permanent). Attach and deletion lock the asset
  row (`AssetRepository.lockById`) inside a transaction. GC defaults to dry run
  (`ASSET_GC_DRY_RUN=true`)
- Scheduled maintenance (ADR 025) runs from each worker's `MaintenanceScheduler` under a
  PostgreSQL lease (`LockPort`), never as BullMQ repeatable jobs; add a job to the list in
  src/module/maintenance/maintenance-catalog.ts and maintenance.module.ts, safe to run at any
  time. Tests run jobs with `runOnce` (`MAINTENANCE_ENABLED=false` in the int env);
  `flushTestRedis` refuses the dev database
- Observability (ADR 026, docs/observability.md): metrics only through `MetricsPort`, each
  defined once in src/common/telemetry/metric-catalog.ts (bounded labels; never an id or a
  URL); alert rules (ops/alerts) and the dashboard (ops/dashboards) use those names, a test
  checks it. Spans through `Tracing`; the trace rides in job data and outbox rows. `/metrics`
  is on the health ports only (`API_HEALTH_PORT`, `WORKER_HEALTH_PORT`), never on `API_PORT`.
  A new `ALERT` log line needs its metric and rule. Logs are redacted (redact.ts): never log
  a secret anyway. `npm run observability:up` — local collector, Jaeger, Prometheus, Grafana
- `npm run test:storage` — the StoragePort contract suite alone (no DB/Redis); point it at
  R2 with env vars only (docs/storage-providers.md). R2 is the only production provider;
  MinIO is the stand-in for local, CI and E2E
- `npm run test:e2e:smoke` (every PR) / `npm run test:e2e` (nightly: every flow and failure
  scenario) — the built images on their own Compose stack (`docker-compose.e2e.yml`, project
  `light-stream-e2e`, own database, Redis and buckets; never the dev stack). Needs Docker and
  FFmpeg; `E2E_BUILD=false` reuses the images, `E2E_KEEP_STACK=true` keeps the stack
  (docs/e2e.md). Short windows only in that stack, never in production defaults
- `npm run test:e2e:r2`, `npm run test:edge-live` — the real R2 / Cloudflare release checks:
  opt-in, skipped without their E2E_* credentials, staging resources only, never in the
  default suites (docs/manual-checks.md, `release-gate.yml`)
- Staging Cloudflare (docs/cloudflare-staging-setup.md): `npm run staging:secrets` generates the
  delivery, webhook and service-token secrets into the git-ignored `.env.staging` (Main's private
  key into `.keys/staging/`), `npm run staging:worker-secret` puts `DELIVERY_KEYS` into the Worker
  through wrangler's stdin, `npm run check:staging` verifies every resource. Never print, paste or
  commit a secret: `.env.*` files are git-ignored except `*.example`; ask the user to fill values
  in the file, never in chat
- `npm run console` — the manual test console (tools/console, docs/console.md) on
  `http://localhost:4200`: plays Main (signs service tokens, receives and verifies webhooks) and
  the front end (browser upload to R2, hls.js playback); runs the Node edge stub when
  `DELIVERY_BASE_URL` is local. Bound to localhost only; never deployed
- Staging VM (docs/oracle-staging.md, Oracle free Arm VM, never production):
  `npm run staging:push` uploads the code and `.env.staging` over SSH (stdin, never printed),
  builds the images on the VM, runs the `migrate` image target, starts `docker-compose.staging.yml`
  (api/worker in host network bound to 127.0.0.1; nothing public). `staging:tunnel` (SSH -L api,
  -R webhooks) + `npm run console` test it; `staging:status|logs|stop|start`. One worker per
  Cloudflare queue: stop the VM worker before `check:staging` or a local staging worker
- `npm run load -- <scenario>` — load tests on a local load stack, never production; the
  results go to docs/capacity.md (docs/load-testing.md)
- Security on every PR (docs/security.md): `npm audit --audit-level=high`, gitleaks (allowlist
  in `.gitleaks.toml` names test-only values; never allowlist a real secret), Trivy on the
  images, `test/security.int-spec.ts` (every route but health needs a token and is in the
  OpenAPI document) and `test/e2e/security.e2e-spec.ts` (no key, URL or secret in any response).
  The images run as uid 1000 with a read-only root filesystem: write only to
  `WORKER_TEMP_DIR` (/work) or the OS temp dir (/tmp)
- `npm run test:r2-events` — opt-in live test against real R2 + Cloudflare Queue; skipped
  unless the E2E_* variables are set (docs/object-events.md)
- `npm run db:migrate` — apply migrations (never run on boot). Write migrations that work on
  a non-empty table (the test DB keeps rows between runs)
- File access goes only through `StoragePort`; object keys only from
  src/module/asset/domain/object-keys.ts. Read an original from its upload session
  (`session.original`), never by rebuilding its key: older originals keep their old key
  until `npm run storage:relocate` moves them (ADR 024). Never download a whole file to inspect it: read
  ranges (`StorageByteSource`); never extract archives (ADR 019)
- Errors a retry can't fix (the file is the problem) declare `readonly permanent = true`:
  the job fails on that attempt (ADR 019)
- `npm run keys:generate` — local Ed25519 service-token keypair (private key in git-ignored
  `.keys/`, public key into .env); `npm run token:dev` — a token for curl (docs/service-auth.md)
- `npm run openapi:generate` after any API change, and commit docs/openapi.json;
  `npm run openapi:check` (CI) fails if it is stale. Breaking changes need a new API version

## Internal API rules

- Routes are `/internal/v{n}/…` (global prefix + URI versioning, set in
  src/runtime/configure-api-app.ts); controllers declare `version: '1'`
- Every route requires a service token (global guard); only health probes are `@Public()`.
  Tokens need scope `streaming:internal`; `/admin/…` routes (and `@RequireScope(SERVICE_SCOPES.admin)`)
  need `streaming:admin` (ADR 022)
- Controllers go in `*HttpModule`s imported by ApiModule only — never by WorkerModule;
  consumers go in `*EventsModule`s / `*JobsModule`s imported by WorkerModule only (ADR 017, 018)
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
