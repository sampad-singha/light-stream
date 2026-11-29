# Streaming Service (NestJS) — Incremental Build Plan for a Claude Agent

## How the agent should work

- Do **one task at a time**, in order. Each task ends with a service that runs and has tests passing for that task. Don't start the next task until the current one is done.
- Don't build ahead. If a later task needs a hook, add only an interface or a TODO.
- Record every architectural decision you make (or change) in `docs/adr/NNN-title.md`. One short ADR per decision.
- Follow the existing skills for code style, testing and NestJS conventions. This plan only covers architecture.
- When a task says "port", define a TypeScript interface in the domain/application layer and an adapter in an infrastructure layer. Business logic must never import a vendor SDK directly.

---

## Global architectural rules (apply to every task)

1. **Ports and adapters (hexagonal).** Hide every external system behind a port: storage, object events, job queue, transcoder, token signing, outbound webhooks, clock and ID generation. Pick the vendor adapter through config.
2. **The database is the source of truth.** Queues carry only "do X for asset Y". If a queue loses everything, the database must have enough to rebuild the work.
3. **Everything is idempotent.** Every use case must be safe to run twice with the same input: API calls (via idempotency key), event handling (via dedupe), job steps (via checkpoints) and webhook sends (via `eventId`).
4. **Explicit state machine.** Asset status changes only through one domain method that checks the transition is allowed and increments `version`. Every change writes an outbox event in the same transaction.
5. **Provider-neutral data.** Store **object keys**, never provider URLs. Generate URLs only when needed, through a port.
6. **Two runtimes, one codebase.** `api` (HTTP only, never heavy work) and `worker` (consumers, pipelines, schedulers). They share domain and infrastructure modules and have separate entry points and separate scaling.
7. **Config-driven limits.** File-size limits, allowed types, encoding ladder, retry policies, concurrency and TTLs all come from configuration. None are hardcoded.
8. **Local dev is vendor-free.** Docker Compose runs PostgreSQL, Redis and **MinIO** (S3-compatible). All tests except provider-specific adapter tests must pass against MinIO.

### Platform swap map (what changes when moving R2 → S3, etc.)

| Concern | Port | Default adapter | Swap options (adapter only) |
|---|---|---|---|
| Object storage | `StoragePort` | S3-compatible client (R2 via endpoint) | AWS S3, MinIO, GCS (S3 interop), Azure (new adapter) |
| "Object uploaded" events | `ObjectEventSource` | Cloudflare Queue (HTTP pull) | S3 → SQS / EventBridge, MinIO → webhook/AMQP, Polling fallback |
| Background jobs | `JobQueuePort` | BullMQ + Redis | SQS, RabbitMQ, pg-boss |
| Transcoding | `TranscoderPort` | Local FFmpeg | AWS MediaConvert, external encoder API |
| Delivery tokens | `DeliveryTokenSigner` + edge verifier | HMAC path token + Cloudflare Worker | CloudFront Function / Lambda@Edge, Fastly Compute, Nginx `secure_link` |
| Outbound events | `EventPublisher` | Signed HTTP webhooks to Main | Message bus (SNS, Kafka) later |

---

## Task 1 — Project foundation and runtime split

**Goal:** A NestJS monorepo-style project with two entry points and the layered structure, running locally.

**Architectural decisions**
- Layers: `domain` (entities, state machine, no framework imports), `application` (use cases and ports), `infrastructure` (adapters, DB, vendors), `interfaces` (HTTP controllers, queue consumers, schedulers).
- Entry points: `main.api.ts` and `main.worker.ts`. The worker process starts no HTTP server, except a tiny health endpoint.
- A typed config module validated at startup. Fail fast on missing config.
- Health: `/health/live` and `/health/ready` (ready checks DB, Redis and storage).
- Docker Compose: PostgreSQL, Redis, MinIO.
- Ports for `Clock` and `IdGenerator`: prefixed, sortable IDs such as `ast_`, `upl_`, `evt_` (ULID-style).

**Done when:** both processes boot, health checks pass, and CI runs lint, unit tests and integration tests against Compose.

---

## Task 2 — Domain model, persistence and state machine

**Goal:** The core data model and the rules for asset status.

**Architectural decisions**
- Entities:
  - `Asset`: type, status, version, metadata, error code, attached flag, profile version.
  - `UploadSession`: mode single/multipart, expiry, expected size and type, state.
  - `ProcessingJob`: per asset and pipeline, with attempt count and checkpoints of completed steps.
  - `AssetOutput`: kind, object key, metadata. Only keys, never URLs.
  - `OutboxEvent`.
  - `InboxMessage`: dedupe table for incoming object events.
  - `IdempotencyRecord`.
- Asset states: `pending_upload → uploaded → queued → processing → ready | failed`, plus `expired`, `deleting` and `deleted`. The transition table lives in the domain layer and is unit-tested.
- Optimistic concurrency on `Asset` using `version`.
- Use one repository interface per aggregate (ports). Use the ORM only in infrastructure.
- Migrations are versioned and run as a separate step, not automatically on app boot.

**Done when:** migrations apply cleanly, every allowed and forbidden transition is tested, and the repositories pass integration tests.

---

## Task 3 — Storage abstraction

**Goal:** All file access goes through one provider-neutral port.

**Architectural decisions**
- `StoragePort` operations:
  - presign single PUT (with content-type and length constraints)
  - multipart: create, sign part URLs in batches, complete, abort
  - head object
  - get as a read stream
  - put from a stream or file
  - delete one object, delete by prefix
  - list by prefix
- The adapter is an S3-compatible client configured with `endpoint`, `region`, `bucket`, credentials and `forcePathStyle`. R2, S3 and MinIO all work with config changes only.
- The service owns the **object key layout**. It is defined in one place:
  - `originals/{assetId}/source`
  - `outputs/{assetId}/v{profileVersion}/...`
  - `tmp/...` is not used. Temporary data stays on worker disk.
- Use separate logical buckets or prefixes for originals and outputs. Bucket names come from config.
- Set HTTP cache headers at upload time (immutable outputs), so they work on any CDN.

**Done when:** a contract test suite for `StoragePort` passes against MinIO, and the same suite can run against R2 or S3 by changing env vars.

---

## Task 4 — Internal API and service-to-service authentication

**Goal:** A secure, versioned API that only Main can call.

**Architectural decisions**
- All routes live under `/internal/v1`. Generate an OpenAPI spec from code and treat it as the contract with Main.
- Auth is behind a guard interface:
  - Default: a short-lived signed service token (JWT or HMAC) with issuer, audience and expiry.
  - mTLS: supported by terminating it at the ingress or proxy, which forwards the verified identity to the guard.
- Idempotency middleware: an `Idempotency-Key` header on every POST that creates something. Store the request hash and the response, and return the stored response on repeat calls.
- One error model: stable `errorCode`, a message and a `correlationId`.
- Correlation ID: accept `X-Correlation-Id` from Main and pass it through logs, jobs and webhooks.
- Endpoints in scope (stubbed until their task): create upload, sign parts, complete hint, get asset, batch get, attach, detach, delete, retry.

**Done when:** unauthenticated calls are rejected, an idempotent replay returns the same response, and the OpenAPI spec is published.

---

## Task 5 — Upload sessions

**Goal:** Main can request an upload slot and get direct-to-storage upload instructions.

**Architectural decisions**
- Create-upload use case:
  1. Validate the declared type and size against an **upload policy per asset type** in config.
  2. Create the `Asset` (`pending_upload`) and the `UploadSession`.
  3. Choose single or multipart by a size threshold: a single presigned PUT up to the threshold, multipart above it. The threshold and the part size are config values, both 64 MiB by default (ADR 016).
  4. Return instructions with an expiry.
- Multipart: return the part size and count only. Part URLs are signed on demand in batches, so long uploads never hold expired URLs.
- Session TTL comes from config (for example 24 hours). Never treat the upload URL as permanent.
- Uploads go to the storage provider's own endpoint, never a CDN-proxied custom domain.
- The declared type and size are **hints only**. They are verified again on completion and in Task 8.
- **Completion:** the browser finishes, then Main calls complete. Streaming verifies against storage (HEAD for a single PUT; ListParts, then CompleteMultipartUpload from storage's parts list for multipart), then runs `confirmUpload`. The client's ETags and sizes are never used. Repeating complete returns the same result.
- **Crash safety:** the create request's `Idempotency-Key` is stored on the session under a UNIQUE constraint per caller. A retry finds the session by it, and finishes the multipart initialisation if a crash interrupted it.
- **Expiry:** a use case expires sessions past their TTL: abort the multipart upload, delete any object, set `expired`, write an outbox event. Task 14 schedules it.

**Done when:** a file can be uploaded to MinIO with the returned instructions (single and multipart) and reaches `queued` after the complete call, in an integration test.

---

## Task 6 — Upload detection through object events

**Goal:** A backup trigger for single-PUT uploads. The complete call from Main (Task 5) is the primary trigger and stays required.

**Architectural decisions**
- `ObjectEventSource` port. Every trigger feeds **one idempotent use case**, `confirmUpload` (built in Task 5):
  - The complete call from Main (Task 5): the primary, required trigger for both modes.
  - Adapter A: Cloudflare Queue HTTP pull consumer, for R2 event notifications. A backup for **single PUT only**.
  - Future adapters: SQS (S3) and MinIO notifications.
  - There is no polling confirmation of `pending_upload` sessions. The reconciler only expires abandoned sessions (Task 14).
- For an object event:
  1. Dedupe through `InboxMessage` (this task).
  2. Then `confirmUpload` (Task 5): head the object and check size against the session; move the asset to `uploaded`; create a `ProcessingJob` and move to `queued`. The state changes happen in one transaction, with an outbox event per change.
- **Acknowledge the external message only after the DB commit.** If the service crashes before that, the message is delivered again and the dedupe catches it.
- Multipart: completion happens only on the complete call, using the parts list from storage (Task 5). An object event never completes a multipart upload, and nothing auto-completes one; an upload nobody called complete for is abandoned and expires.

**Done when:** a single-PUT object event reaches `queued` (also when complete is never called), the event plus a complete call cause no duplicate jobs, and duplicate events cause no duplicate jobs.

---

## Task 7 — Job queue infrastructure

**Goal:** Reliable background execution with automatic retry.

**Architectural decisions**
- `JobQueuePort` with `enqueue(jobType, payload, options)` and a consumer registration interface. The default adapter is BullMQ.
- Use separate queues per workload: `video`, `document`, `image`, `webhooks` and `maintenance`. Each has its own concurrency setting, so a video backlog never blocks documents or webhooks.
- Deterministic job IDs (`{assetId}:{pipeline}:{attempt-group}`) prevent duplicate enqueues.
- Retry policy per queue comes from config: max attempts, exponential backoff with jitter, and a hard timeout per job.
- Stalled jobs from dead workers are re-queued automatically. That is the adapter's job, and it is configured in this task.
- **Final failure:** after the last attempt, run a domain use case that marks the asset `failed` with an `errorCode` and writes an outbox event. Failed jobs are kept for inspection.
- Enqueue happens **after** the DB commit. If enqueue fails, the reconciler (Task 14) re-enqueues anything `queued` with no live job.

**Done when:** a deliberately failing job retries, then marks the asset `failed`. Killing a worker mid-job leads to the job being picked up again.

---

## Task 8 — Validation and metadata pipeline (all file types)

**Goal:** Every upload is checked before processing, and documents and images become `ready`.

**Architectural decisions**
- The pipeline is a list of **steps** with checkpoints. Each step records its completion on `ProcessingJob`, and a retry skips completed steps. The same framework is reused by video in Task 9.
- Validation:
  - Detect the real file type from magic bytes, not the extension or MIME header.
  - Check the size limit and the allowed-types policy again.
- Metadata:
  - Documents: page count, if cheap to get.
  - Images: dimensions.
  - Video: run `ffprobe` through `TranscoderPort` for duration, resolution and codecs. Then hand off to the video pipeline.
- Documents: no conversion. The asset becomes `ready` with its original as the output.
- Images: optional resized versions behind a feature flag.
- Workers stream from storage. Files go to local temp disk only when a tool needs random access.

**Done when:** PDF/DOCX/PPTX/images reach `ready`, a renamed `.exe` disguised as `.pdf` fails with a clear `errorCode`, and a retry after a mid-pipeline crash resumes.

---

## Task 9 — Video transcoding

**Goal:** Convert a source video into the renditions in the encoding ladder.

**Architectural decisions**
- `TranscoderPort` (probe, transcode rendition, extract audio, capture frame). The default adapter runs FFmpeg as a child process with a timeout and progress parsing.
- **Encoding profiles are versioned config** (for example `profile v1` = 1080p/720p/480p with set bitrates). The asset stores `profileVersion`, and outputs live under `v{profileVersion}/`, so a future re-encode never overwrites live files.
- Skip renditions larger than the source resolution.
- **Fan-out and fan-in:** one child job per rendition, plus a parent "finalize" job that runs when all children succeed (BullMQ flows, or an equivalent behind the port). Renditions are retried individually.
- Workspace: each job gets its own temp directory, deleted in `finally` and swept on worker startup.
- **Disk-based admission:** a worker accepts a video job only when free disk is at least the source size times a configurable factor.
- Upload each finished rendition right away, then delete its local copy.
- Progress: update `ProcessingJob` progress in the DB. Emit outbox events only on step changes.

**Done when:** a sample video produces all expected renditions in MinIO, a killed rendition job retries alone, and temp disk is empty after jobs finish.

---

## Task 10 — HLS packaging and thumbnails

**Goal:** Outputs a standard HLS player can play.

**Architectural decisions**
- Format: HLS with **fMP4 (CMAF) segments**. That keeps the door open for DASH and DRM later without re-packaging. Use TS only if a target device needs it (record that in an ADR).
- Segment length is config (for example 4–6 seconds). Write a master playlist plus one playlist per rendition.
- **All URIs inside playlists are relative.** This is required for the path-token delivery scheme in Task 12, and it makes the outputs work on any CDN.
- Outputs are immutable, with long-lived cache headers set at upload.
- Thumbnails: a poster image plus an optional thumbnail strip for scrubbing. Stored as `AssetOutput` entries.
- After finalize: the asset becomes `ready`, with an outbox event that includes duration, dimensions and which outputs are available.

**Done when:** the master playlist plays in hls.js from MinIO (through a local static proxy), and the poster exists.

---

## Task 11 — Outbox and webhooks to Main

**Goal:** Main is reliably told about every status change.

**Architectural decisions**
- The outbox table is written in the same transaction as each status change (already done since Task 2). A dispatcher in the worker process publishes pending events through `EventPublisher`.
- The default publisher is an HTTP webhook:
  - Sign `timestamp + "." + rawBody` with HMAC-SHA256.
  - Send signature, timestamp and key-id headers.
  - Support secret rotation through the key id.
- Event envelope: `eventId`, `eventType`, `schemaVersion`, `occurredAt`, `assetId`, `assetVersion` and data. Main uses `assetVersion` to ignore stale or out-of-order events.
- Delivery: retries with exponential backoff and jitter for up to about 24 hours, then the event is marked `dead`. An admin replay endpoint republishes by time range or by asset.
- Delivery is ordered per asset (one in-flight event per asset). Different assets go out in parallel.
- Progress is limited: stage changes plus coarse milestones only.

**Done when:** a fake Main receiver gets every event once it is up, events sent while it was down arrive after recovery, and duplicates carry the same `eventId`.

---

## Task 12 — Delivery tokens and edge verifier

**Goal:** Secure, cacheable playback and download, without Streaming on the hot path.

**Architectural decisions**
- **Token format** is documented as a small spec, so any edge can implement it:
  - HMAC-signed claims: `assetId` or path prefix, `exp`, `kid`, and optionally `sub` and `scope` (`play` or `download`).
- **Path-token URL scheme:** `/{scope}/{assetId}/{token}/{path}`. Relative playlist URIs from Task 10 carry the token to every segment automatically.
- `DeliveryTokenSigner` lives in Streaming. It is also published as a shared spec plus key, so **Main can sign tokens locally**. Keys are rotated by `kid`, and verifiers accept the current and previous key.
- **Edge verifier** is a separate deployable (default: Cloudflare Worker). It checks the token, removes it from the cache key, serves from the edge cache, and falls back to storage on a miss. Downloads set `Content-Disposition`.
  - To move to another CDN, re-implement the same small verifier there (CloudFront Function, Fastly, Nginx `secure_link`). Streaming and Main stay unchanged.
- Token lifetime comes from config (for example the video duration plus a buffer, or a fixed few hours). Renewal is the player's job, through Main.
- Keep `POST /internal/v1/playback-sessions` and `download-sessions` only as fallbacks. They use the same signer.
- Optional later: AES-128 HLS encryption with a key endpoint that checks the token and is never cached.

**Done when:** a valid token plays the full video past the time a short token would have expired, a tampered or expired token gets 403, and a second viewer is served from cache (verified by cache headers).

---

## Task 13 — References, deletion and storage lifecycle

**Goal:** Nothing is deleted while in use, and nothing is kept forever by accident.

**Architectural decisions**
- Main calls `attach` when it saves a record that uses an asset and `detach` when it stops. Track a reference count or a flag on `Asset`.
- **Unattached ready assets** older than N days (config) are deleted automatically.
- Delete flow: Main requests it, the asset moves to `deleting`, a background job deletes by prefix (originals and outputs) in batches, then the asset becomes `deleted` and an outbox event is sent. The request is idempotent and returns `202`.
- Refuse to delete an asset that is still attached, unless the request says `force`.
- Storage lifecycle rules (abort incomplete multipart uploads, optional cold storage for originals) are written as **infrastructure config per provider**, not app code. Document them for R2 and S3.

**Done when:** deleting a video removes every object under its prefixes, a repeated delete is a no-op, and a never-attached test asset is collected after the configured time.

---

## Task 14 — Maintenance and reconciliation jobs

**Goal:** Self-healing for every gap the event flow can leave.

**Architectural decisions**
- Scheduled jobs run in the worker on the `maintenance` queue. **Only one instance** runs each job, using a distributed lock (PostgreSQL advisory lock or Redis lock, behind a `LockPort`).
- Jobs:
  1. **Expired sessions:** `pending_upload` past TTL → abort multipart (every upload for the key, orphans included), delete the object if any, set `expired`. The use case exists since Task 5 (`ExpireUploadSessions`); this task schedules it.
  2. **Missed uploads:** only **single-PUT** sessions whose object exists but was never confirmed → `confirmUpload` (the same use case as Tasks 5 and 6). It never completes a multipart upload.
  3. **Lost jobs:** `queued` or `processing` with no live queue job, or stuck past a timeout → re-enqueue from the last checkpoint.
  4. **Stalled outbox:** pending events older than a threshold → hand back to the dispatcher.
  5. **Orphan objects:** objects under `originals/` with no asset row → delete after a grace period.
  6. **Temp disk:** clean the worker workspace.
- Every job is safe to run at any time, and the intervals come from config.

**Done when:** flushing Redis mid-processing still ends with every asset reaching a final state, and every job's behaviour is covered by integration tests.

---

## Task 15 — Observability and operations

**Goal:** You can see what is happening and fix it without SSH.

**Architectural decisions**
- Structured logs with `correlationId`, `assetId` and `jobId` on every line.
- Metrics through a `MetricsPort` (Prometheus or OpenTelemetry adapter):
  - queue depth and age per queue
  - job duration per step
  - failure rate by `errorCode`
  - outbox lag
  - webhook delivery failures
  - free disk per worker
- Tracing: OpenTelemetry spans across the API, the job and the outbound webhook.
- Admin endpoints (internal auth): retry an asset, replay webhooks, view job and step history for an asset.
- Alerts are defined as config or docs: queue age over threshold, failure spike, outbox lag, and dead events.

**Done when:** one asset's full lifecycle can be traced from upload to `ready` in logs and traces, and the metrics endpoint shows every listed series.

---

## Task 16 — End-to-end, failure testing and hardening

**Goal:** Prove the system survives real-world failure before production.

**Architectural decisions**
- E2E suite on Compose (MinIO, Postgres, Redis, a fake Main, and a local edge-verifier stub). It covers the full flow for video, document and image.
- Failure scenarios must pass:
  - Kill a worker during transcoding.
  - Deliver duplicate object events.
  - Flush Redis.
  - Take Main down for an hour.
  - Restart the database mid-job.
  - Expire a token during playback.
  - Abandon an upload.
- Provider swap check: run the storage contract tests (Task 3) and one E2E flow against real R2 and against real S3, changing config only.
- Security review:
  - No provider credentials ever reach clients.
  - Every internal route is authenticated.
  - Presigned URLs have short TTLs.
  - File type is verified from the bytes.
  - Webhook signatures are verified.
- Load test: concurrent uploads plus playback token issuing. Record a capacity baseline per worker size.

**Done when:** every scenario passes, the provider-swap check passes, and the results are recorded in `docs/`.

---

## Milestones

| Milestone | Tasks | Outcome |
|---|---|---|
| M1: Skeleton | 1–4 | Service runs, talks to Main securely, file access is provider-neutral |
| M2: Uploads work | 5–7 | Files upload, and completion is verified against storage (never trusting the client). Job system is reliable. |
| M3: Media ready | 8–10 | Documents, images and videos are processed into playable HLS |
| M4: Integrated | 11–12 | Main is notified reliably, and playback is secure and cached |
| M5: Production-ready | 13–16 | Lifecycle, self-healing, observability, proven by failure tests |
