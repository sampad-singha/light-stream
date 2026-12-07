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
| "Object uploaded" events (backup trigger) | `ObjectEventSource` | Cloudflare Queue (HTTP pull); `none` locally | S3 → SQS / EventBridge |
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
  - Adapter `cloudflare-queue`: Cloudflare Queue HTTP pull consumer, for R2 event notifications (rule: object-create, prefix `originals/` only). A backup trigger.
  - Adapter `none` (default, local dev): events off; the complete call alone is correct.
  - An in-memory fake for tests. No MinIO notification adapter: it would never run in production for a backup-only path. Future: SQS (S3).
  - Consumer (worker only): batch 10, visibility timeout 60 s, 5 s poll interval when the queue isn't full, an on/off switch. Queue side: max retries 5 and a dead-letter queue with no automatic consumer.
  - Message handling: ack after the DB commit; transient errors stay unacknowledged; unknown keys, duplicates, refusals and malformed messages are acknowledged and logged (ADR 017).
  - Events for completed multipart objects confirm idempotently too (a crash between storage completion and the DB commit).
  - Inbox retention 7 days (config), longer than the queue's message retention (checked at startup); the purge is scheduled in Task 14.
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
- Ports `JobQueue` (enqueue) and `JobWorkers` (consume, worker only), with a `JobConsumer` the application implements. The default adapter is BullMQ (ADR 018).
- Use separate queues per workload: `video`, `document`, `image` and `maintenance`. Each has its own concurrency setting, so a video backlog never blocks documents. Generic files run on `document`. Webhooks have no queue: the worker's dispatcher polls the outbox table (Task 11, ADR 022).
- **Job IDs: the queue job id is the `ProcessingJob` row id (`job_…`).** A duplicate enqueue with the same id is a no-op. An admin retry creates a new `ProcessingJob` row, so a new job id, and the old attempt history is kept. The reconciler decides from the DB status, not from Redis: a failed job keeps its id in Redis for its retention period, so re-adding it would be ignored.
- Retry policy per queue comes from config: max attempts, exponential backoff (30 s doubling to at most 30 min, ±20 % jitter), and a hard timeout per job that **stops the work** (its signal kills child processes). BullMQ has no job timeout of its own; the adapter's wrapper provides it.
  - video 3 attempts, 2 h; document and image 5 attempts, 10 min; maintenance 3 attempts, 15 min. Concurrency per worker: video 1, document 4, image 4, maintenance 1.
- Stalled jobs from dead workers are re-queued automatically (lock + stalled check, configured in this task). A job interrupted more than `JOB_MAX_STALLED_COUNT` times fails with `PROCESSING_INTERRUPTED`. On shutdown, running jobs get a grace period, then go back to the queue without using an attempt.
- **Final failure:** after the last attempt, a use case marks the job and the asset `failed` with an `errorCode` and writes an outbox event, before the queue records the failure. Failed jobs are kept 14 days for inspection, completed ones 1 day.
- Enqueue happens **directly after** the DB commit, not through the outbox. A failed enqueue fails the caller, whose retry enqueues; a lost one (crash between commit and enqueue) is left to the reconciler (Task 14), which re-enqueues anything `queued` with no live job.
- Redis: AOF with `appendfsync everysec` and `maxmemory-policy noeviction` in production and in Compose; both runtimes warn at startup when the policy isn't `noeviction` (docs/job-queue.md).
- Pipeline handlers arrive in Task 8. Until then production registers none, no queue is consumed, and jobs wait. Tests use test-only handlers.

**Done when:** a deliberately failing job retries, then marks the asset `failed`. Killing a worker mid-job leads to the job being picked up again.

---

## Task 8 — Validation and metadata pipeline (all file types)

**Goal:** Every upload is checked before processing, and documents and images become `ready`.

**Architectural decisions**
- The pipeline is a list of **steps** with checkpoints. Each step records its completion on `ProcessingJob`, in the same transaction as its results, and a retry skips completed steps. The same framework is reused by video in Task 9 (ADR 019).
- **Permanent vs transient failures:** `UNSUPPORTED_FILE_TYPE`, `TYPE_NOT_ALLOWED`, `SIZE_MISMATCH`, `FILE_TOO_LARGE`, `CORRUPT_FILE`, `MACRO_ENABLED_DOCUMENT` and `IMAGE_DIMENSIONS_TOO_LARGE` fail on the first attempt (BullMQ's unrecoverable error, behind the queue port). Storage or DB errors, timeouts and anything unknown are retried.
- Validation:
  - Detect the real file type from the bytes, not the extension or MIME header: `file-type` on the head (behind a `FileTypeDetector` port), ZIP containers by their central directory only (never extracted; zip-bomb safe), text by content. Only the needed byte ranges are read.
  - Reject Office files with VBA macros (`MACRO_ENABLED_DOCUMENT`).
  - The real type is the truth: saved as `detectedContentType` and used for delivery. A different but allowed type passes (logged); `TYPE_NOT_ALLOWED` only when the real type isn't allowed.
  - Check the size limit and the allowed-types policy again.
- Metadata (an extensible field):
  - Documents: none for now (page counts skipped).
  - Images: dimensions from the header only; over `IMAGE_MAX_PIXELS` (50 MP) fails.
  - Video: run `ffprobe` through `TranscoderPort` (on a presigned GET) for duration, resolution and codecs. Then hand off to the video pipeline (Task 9 registers it).
- Documents and generic files: no conversion. The asset becomes `ready` with its original as the output, copied inside storage to `outputs/` (originals are never served).
- Generic files: an allowlist (ZIP, CSV, TXT, XLSX, JSON); ZIPs stored as-is; a content-scan step hook for a future virus scanner.
- Images: optional resized WebP versions behind a feature flag (off): configured widths, never upscaled, auto-rotated, metadata stripped (`sharp`, behind an `ImageProcessor` port).
- FFmpeg is installed, not bundled: pinned in the worker image and CI, paths from config, and the worker is not ready without ffprobe.
- Workers stream from storage. Files go to local temp disk only when a tool needs random access.

**Done when:** PDF/DOCX/PPTX/images reach `ready`, a renamed `.exe` disguised as `.pdf` fails with a clear `errorCode`, and a retry after a mid-pipeline crash resumes.

---

## Task 9 — Video transcoding

**Goal:** Convert a source video into the renditions in the encoding ladder.

**Architectural decisions**
- `TranscoderPort` (probe, encode a rendition, encode the audio; capture frames in Task 10, which also moved bitrate measurement onto the HLS segments). The default adapter runs FFmpeg as a child process with the job's abort signal, progress parsing and a stall watchdog (no progress for 10 min: killed, transient).
- **Encoding profiles are versioned config** (`src/config/encoding-profiles.ts`). The asset stores `profileVersion`, and outputs live under `v{profileVersion}/`, so a future re-encode never overwrites live files. **Profile v1** (ADR 020): 1080p/720p/480p/360p by the short side; H.264 High 8-bit yuv420p; capped CRF 23 with maxrate 5/3/1.5/0.8 Mbps and bufsize 2 × maxrate; veryfast; source fps capped at 30, CFR; keyframes every 2 s with no scene cuts; AAC-LC 128 kbps stereo 48 kHz encoded once as a shared track; rotation applied; HDR/10-bit tone-mapped to 8-bit SDR (zscale).
- Skip renditions larger than the source resolution; keep the aspect ratio. Record each rendition's measured average and peak (per 6 s segment) bitrate.
- **Fan-out and fan-in:** one child job per rendition and one for audio, plus a parent "finalize" job that runs when all children succeed (BullMQ flows behind the port). Ids derive from the `ProcessingJob` id: `job_…-1080p`, `job_…-audio`, `job_…-finalize`. Each child retries on its own; one failing for good fails the asset. Children are rows in `processing_tasks`.
- **Timeout per child:** `duration × 2 + 15 min`, 30 min to 12 h (config).
- **Source input:** each child downloads the original (streamed) to its own workspace; never reads over a presigned URL. Workspace deleted in `finally`; a startup sweep removes those of dead processes.
- **Disk-based admission:** source size × 2 + 5 GiB free, else back in the queue after ~2 min without using an attempt; after 6 h in total, `INSUFFICIENT_WORKER_DISK` plus an alert. Video workers need at least 60 GB of disk.
- **Limits (permanent):** `DURATION_TOO_LONG` (over 6 h), `RESOLUTION_TOO_HIGH` (above 4K), `CORRUPT_FILE` (no video stream or unreadable).
- Upload each finished rendition right away, then delete its local copy.
- Progress: written at most every 10 s when changed; the job's progress is the renditions' average weighted by pixels; it also feeds the stall watchdog. Outbox events only on step changes.

**Done when:** a sample video produces all expected renditions in MinIO, a killed rendition job retries alone, and temp disk is empty after jobs finish.

---

## Task 10 — HLS packaging and thumbnails

**Goal:** Outputs a standard HLS player can play.

**Architectural decisions** (ADR 021)
- **Format:** HLS with **fMP4 (CMAF) segments**, VOD playlists, **6 s segments** on the 2 s keyframes, so boundaries line up across renditions. fMP4 keeps the door open for DASH and DRM later without re-encoding. Use TS only if a target device needs it (record that in an ADR).
- **`PackagerPort`**; the default adapter is FFmpeg's HLS muxer with `-c copy`, which writes the segments and the per-rendition and audio playlists. Shaka Packager can replace it (e.g. for DRM).
  - `-avoid_negative_ts disabled` keeps the B-frame delay and the AAC priming as edit lists, so audio and video start together.
- **Encode, then segment, in each rendition job:** encode, package, upload the segments and then the playlist, delete the local files. **No encoded MP4 is stored**, and Task 9's intermediate uploads are removed. The original is kept; re-encodes start from it.
- **The master playlist is written by our code**, in the finalize job, from known data:
  - `CODECS` (from the encoded streams), `RESOLUTION`, `FRAME-RATE`
  - `BANDWIDTH` (the measured peak segment bitrate, video plus audio) and `AVERAGE-BANDWIDTH`
  - one shared `AUDIO` group
  - **no audio-only variant** (a player could switch to it and show black); the audio playlist stays available for a future "listen only" mode
- **All URIs inside playlists and the thumbnail WebVTT are relative.** This is required for the path-token delivery scheme in Task 12, and it makes the outputs work on any CDN.
- Outputs are immutable, with long-lived cache headers set at upload.
- **Poster:** a frame from the top rendition at 10 % of the duration (at least 1 s).
  - If it is near-black or a flat colour (thresholds in config), try 20 %, 30 %, then 5 %; if all fail, use the first.
  - At most 1280 px wide (never upscaled), JPEG quality 80. Stored as `AssetOutput` kind `poster`.
- **Thumbnail strip, on by default (`THUMBNAILS_ENABLED`),** from the lowest rendition:
  - one frame every 10 s, 160 px wide, tiled 10 × 10 per JPEG sheet
  - a WebVTT index with `#xywh=` fragments
  - stored as kinds `thumbnail_sheet` and `thumbnail_vtt`
- **Encryption:** none for now. AES-128 or CENC can come later by re-packaging the stored segments, with no re-encode.
- **After finalize** (`master_playlist → poster → thumbnails → finalizing`, checkpointed; a retry neither duplicates outputs nor resends the event):
  - the asset becomes `ready`
  - the outbox event's `data` carries:
    - `durationSeconds`, the top rendition's `width` and `height`, `profileVersion`
    - per rendition: name, size, average and peak bitrate
    - `hasAudio`, `hasPoster`, `hasThumbnailStrip`
  - **no keys or URLs** (Main builds playback URLs from `assetId`)
- **Rollout:** an on/off switch per pipeline (`PIPELINE_*_ENABLED`).
  - Video stays **off in production**. A test environment runs real sample lectures through it against the dev R2 bucket.
  - Production enablement is after Task 12, after a manual end-to-end playback check.

**Done when:** the master playlist plays in hls.js from MinIO (through a local static proxy) and switches renditions, the poster exists, and every URI is relative.

---

## Task 11 — Outbox and webhooks to Main

**Goal:** Main is reliably told about every status change.

**Architectural decisions** (ADR 022, docs/webhooks.md)
- The outbox table is written in the same transaction as each status change (already done since Task 2). **Only the six published types** are written: `asset.uploaded`, `asset.processing.started`, `asset.processing.completed`, `asset.processing.failed`, `asset.expired`, `asset.deleted`. `queued` and `deleting` are internal: the version still increments, with no event. **No progress event**: Main polls `GET /assets/{id}` for progress.
- A dispatcher in every worker process publishes pending events through `EventPublisher`. **No `webhooks` queue:** the outbox table is the queue.
  - **Claim in a short transaction, then send:** up to 50 due events, `FOR UPDATE SKIP LOCKED`, `leased_until = now + 60 s`, committed before any request. No transaction is open during an HTTP call. An expired lease makes a row claimable again (crash recovery).
  - Send with concurrency 10; record each result (`sent`, `next_attempt_at`, `dead`) only while still owning the lease. A request starts only while it fits in the lease.
  - Poll every 1 s while there is work, 2 s growing to 5 s while idle.
- The default publisher is an HTTP webhook to **one URL per environment** (`WEBHOOK_URL`; unset, nothing is sent):
  - `X-Streaming-Signature: v1=<hex HMAC-SHA256 of "${timestamp}.${rawBody}">`, `X-Streaming-Timestamp`, `X-Streaming-Key-Id`, `X-Streaming-Event-Id`, `X-Streaming-Event-Type`, `X-Correlation-Id`.
  - **Every attempt is re-signed** with a fresh timestamp; the `eventId` stays. Main allows 5 min drift.
  - Streaming signs with one current key; Main accepts current + previous. Rotation: Main adds the new key, Streaming switches, Main drops the old one after 24 h. Secrets are ≥ 32 random bytes, never in git.
  - 10 s timeout; redirects never followed.
- **Envelope:** `eventId`, `eventType`, `schemaVersion`, `occurredAt`, `assetId`, `assetVersion` and `data`: `status`, `assetType`, plus `errorCode`/`errorMessage` on failure and the Task 10 ready facts on completion. No snapshot, keys or URLs. The outbox row stores exactly this `data`.
- **Responses:** any 2xx is delivered; 400, 410, 422 are dead at once; everything else retries (401/403/404 too, with an alert on a run of them). 429 and 503 honour `Retry-After`.
- **Retries:** 10 s, 30 s, 1 min, 5 min, 15 min, 30 min, then hourly, with jitter, for up to 24 h; then `dead`, with an alert.
- **No per-asset ordering.** Events go out in creation order, best effort; a dead event never blocks later ones. Main ignores an event whose `assetVersion` isn't newer than the one it stored.
- **Admin replay:** `POST /internal/v1/admin/events/replay` by asset and/or time range, optional `eventType`, `status` (dead by default), `dryRun`; at most 10,000 per call. Events go back to pending with a fresh retry budget and the same `eventId`.
- **Scopes** on the service token: every route needs `streaming:internal`, every `/admin` route (and the admin retry route) `streaming:admin`; otherwise 403 `INSUFFICIENT_SCOPE`.
- Retention: sent 30 days, dead 90 days (purge in Task 14).

**Done when:** a fake Main receiver gets every event once it is up, events sent while it was down arrive after recovery, and duplicates carry the same `eventId`. Also: a retry has a fresh timestamp and a valid signature; 400/410/422 are dead at once, 500/401/timeouts retried, `Retry-After` honoured; a dead event doesn't block a later one for the same asset; two dispatchers never send the same event at once; a crashed claim is sent once by another instance after its lease; replay (dry run and real, same `eventId`); `/admin` refuses tokens without `streaming:admin`; key rotation verifies with the new key set.

---

## Task 12 — Delivery tokens and edge verifier

**Goal:** Secure, cacheable playback, viewing and download, without Streaming on the hot path.

**Architectural decisions** (ADR 023, docs/delivery.md)
- **Token v1**, a small spec owned by Streaming (ADR 023 §1) with shared test vectors (`docs/delivery-token-vectors.json`) used by Streaming's tests, the Worker's tests and Main's team:
  - `v1.{base64url(JSON claims)}.{base64url(HMAC-SHA256 over "v1." + claimsPart)}`
  - claims `aid`, `scp` (`play` | `view` | `download`), `pv` (required for play), `exp`, `kid`, optional `sid` (a random session id only Main can map to a user). **No user id.**
- **URL scheme:**
  - play: `/play/{assetId}/v{profileVersion}/{token}/{path}` → `outputs/{assetId}/v{pv}/{path}` (playlists, segments, thumbnails)
  - view: `/view/{assetId}/{token}/{path}` → `outputs/{assetId}/{path}` (an image, its variants, a video's poster; inline)
  - download: `/download/{assetId}/{token}/{displayFileName}` → `outputs/{assetId}/file` (attachment)
  - the token's `aid` (and `pv`) must match the path; anything else 403. Relative playlist URIs from Task 10 carry the token to every segment.
  - **cache key = the path without the token** (and without the download name)
  - **the delivered file of a document, file or image has one fixed key, `outputs/{assetId}/file`**, so the edge finds it from the asset id; earlier files are moved once (`npm run storage:relocate`)
- **Keys:** one delivery key set per environment, separate from the other keys. Main and Streaming sign with one current `kid`; the edge verifies with current + previous (a Worker secret). Rotation: add to the edge → switch signers → remove after 24 h.
- **Lifetimes (config):** play = duration + 1 h (1–6 h), view 24 h, download 1 h. Edge skew 60 s; the edge refuses tokens expiring more than 24 h ahead. Renewal is the player's job, through Main.
- **Edge verifier:** a Cloudflare Worker in `edge/cloudflare-worker/` (its own package), on a custom domain:
  - reads R2 through a binding (private bucket); Cache API with a 1-year edge TTL (immutable objects); `Cache-Control: private` with a modest max-age to the browser
  - CORS (configured LMS origins; GET, HEAD, OPTIONS; Range allowed; Content-Length and Content-Range exposed; no credentials) and `Content-Disposition` (RFC 6266, UTF-8 `filename*`) added after the cache lookup, never cached
  - HEAD and Range supported; no purge on deletion
  - tested in CI with Cloudflare's Vitest integration (workerd/Miniflare); deployed by hand with `wrangler deploy` after a manual staging check
  - to move to another CDN, re-implement the same small verifier there; Streaming and Main stay unchanged
- **Fallback endpoints, built now:** `POST /internal/v1/playback-sessions`, `/view-sessions`, `/download-sessions` (internal scope): ready assets only, the same signer, the full URL and expiry.
- **Revocation:** short lifetimes plus a **deny list by asset id** in Workers KV (each Worker remembers an answer ~60 s). Streaming writes it through an `EdgeDenyList` port (Cloudflare KV adapter, no-op adapter): `POST /internal/v1/admin/assets/{id}/block` (admin scope), and in Task 13 automatically on deletion. Entries expire after the longest token lifetime (24 h). No user-level revocation: Main stops issuing tokens.
- Optional later: AES-128 HLS encryption with a key endpoint that checks the token and is never cached.

**Done when:** a valid token plays the full video past the time a short token would have expired, a tampered or expired token gets 403, and a second viewer is served from cache (verified by cache headers).

---

## Task 13 — References, deletion and storage lifecycle

**Goal:** Nothing is deleted while in use, and nothing is kept forever by accident.

**Architectural decisions** (ADR 024, docs/storage-lifecycle.md)
- **References, not a flag:** `asset_references (assetId, refType, refId)`, unique on all three; `refType`/`refId` are Main's record type and id. `attach`/`detach` are idempotent per record; "attached" = at least one reference. Attach is allowed in every state but `deleting`/`deleted` (409 `ASSET_DELETED`). Detach records `lastDetachedAt`.
- **Garbage collection** (a maintenance job; config): unattached `ready`/`failed` assets where `max(statusChangedAt, lastDetachedAt)` is older than 7 days, and unattached `expired` assets at once. Each is re-checked under the asset's row lock in the transaction that moves it to `deleting`, so a concurrent attach wins. Dry-run mode (on by default for the first production week); at most 500 per run.
- **Deleting while processing: cancel, then delete.** Any state but `deleting`/`deleted` may go to `deleting`; nothing leaves `deleting` but `deleted`. Jobs check the status between steps and, while running, every 10 s; FFmpeg gets the abort. The delete job waits until no processing job or task is running (timeout in config, then proceeds). `pending_upload`: the upload is aborted.
- **Deletion order:** the edge deny list → every object under the asset's prefixes, in batches → in one transaction: child rows (outputs, jobs, references) removed, `deleted`, `asset.deleted` in the outbox. Outbox rows don't cascade from the asset. The asset row stays 90 days as a tombstone (`GET` says `deleted`; `DELETE` again answers the same 202); then it is purged (Task 14).
- **`force`:** deleting an attached asset needs `force=true` and the `streaming:admin` scope; otherwise 409 `ASSET_ATTACHED` / 403.
- **Originals under their type:** `originals/{assetType}/{assetId}/source`; the upload session records the key, so older originals keep working until `npm run storage:relocate` moves them.
- **Storage lifecycle rules** are per-provider config, documented for R2 and S3: abort incomplete multipart uploads after 3 days; `originals/video/` to infrequent access after 30 days (re-encoding from it incurs retrieval fees).

**Done when:** deleting a video removes every object under its prefixes, a repeated delete is a no-op, and a never-attached test asset is collected after the configured time. Also: detach restarts the GC age and a re-attach keeps the asset; an attach racing GC wins; dry run deletes nothing and the cap holds; deleting a processing video cancels its jobs and nothing is left, even from a late job; `asset.deleted` is sent after the child rows are gone; an attached asset needs force and the admin scope.

---

## Task 14 — Maintenance and reconciliation jobs

**Goal:** Self-healing for every gap the event flow can leave.

**Architectural decisions** (ADR 025, docs/maintenance.md)
- **A timer per job in every worker** (`@nestjs/schedule`), each interval ± 10 % jitter; **not** BullMQ repeatable jobs (their schedule lives in Redis). **One runner per job** through a lease in PostgreSQL (`LockPort`; table `maintenance_leases`: claimed with a conditional UPDATE when free or expired, renewed while running, released with the run's result). The winner runs the work directly. Deletion jobs stay on the `maintenance` queue.
- **Jobs** (intervals in config): expired sessions, missed single-PUT uploads, lost work and the stalled-outbox alert every 5 min; GC and the temp-disk sweep (every worker, its own disk) hourly; orphan sweep and purges daily.
- **Lost work** (decided from the DB; Redis asked only whether a job is live): queued 5 min with no live queue job; processing with no progress for 15 min (video 30) and nothing live; deleting 15 min with no live delete job. A NEW `ProcessingJob` replaces a lost one, inheriting its completed checkpoints and a video's finished renditions, so work resumes. After 3 recoveries: `PROCESSING_LOST`; the admin retry (now implemented) starts it again.
- **Missed uploads:** open single-PUT sessions older than 10 min and younger than their TTL: HEAD, then `confirmUpload`; at most 200 per run. Multipart sessions are never completed; they expire.
- **Orphan objects:** storage listed by asset folder (delimiter listing of `originals/{type}/` and `outputs/`); a folder is orphaned when its asset has no row or is deleted/expired and its newest object is older than 24 h. Both buckets; dry run and a per-run cap. Old version folders are left (future work).
- **Purges** in batches of 5,000: idempotency records 24 h, inbox messages 7 d, sent events 30 d, dead events 90 d, tombstones 90 d. No export.

**Done when:** flushing Redis mid-processing still ends with every asset reaching a final state, and every job's behaviour is covered by integration tests. Also: the timers keep firing after a flush; two instances never run a job at once, and a crashed lease holder is taken over; a re-enqueued video resumes from its finished renditions; 3 lost re-enqueues end in `PROCESSING_LOST`.

---

## Task 15 — Observability and operations

**Goal:** You can see what is happening and fix it without SSH.

**Architectural decisions** (ADR 026, docs/observability.md)
- **Logs:** JSON to stdout with `trace_id`, `span_id`, `service.name`, `service.version`, `deployment.environment`, and `correlationId`, `assetId`, `jobId` where known. Redacted on every line: URL query strings (presigned URLs), delivery tokens, Authorization values, webhook signatures, keys and configured secrets.
- **Metrics** through a `MetricsPort` on the OpenTelemetry SDK; exporter by config: Prometheus (default; `/metrics` on each runtime's **health port**, never the API port; optional bearer token) or OTLP. One metric catalog, used by the code, the alert rules and the dashboard:
  - queue depth and oldest waiting job per queue
  - step duration, jobs by outcome, failures by `errorCode` and kind (permanent, transient, lost)
  - outbox lag and dead events; webhook attempts and 401/403/404 answers
  - free disk per worker, readiness, maintenance runs and last success, the object-event DLQ depth
- **Tracing:** OpenTelemetry, OTLP to a collector, parent-based sampling (1.0 staging, 0.1 production). W3C `traceparent` (+ baggage) from Main; the trace rides in BullMQ job data and on outbox rows, and goes out with the webhook: one upload is one trace, from Main's request to the webhook. `X-Correlation-Id` stays.
- **Admin endpoints** (`streaming:admin`, paginated): asset history (jobs, steps with times, attempts, errors, tasks, references, events with delivery state); assets by status and `errorCode`; maintenance status and run-now through the same lease (with dryRun where the job has one); queues; the outbox. No raw SQL or Redis.
- **Alerts** as Prometheus rules in ops/alerts (severity `page` or `ticket`, a runbook line): every `ALERT` log line becomes a metric and a rule; queue wait (document/image > 10 min, video > 1 h), failure spike (> 5 % and ≥ 5 in 15 min, permanent excluded), outbox lag > 10 min, dead events, a 401/403/404 streak, DLQ depth, `PROCESSING_LOST`, worker disk < 20 % / < 10 %, a worker not ready for 5 min, a maintenance job not finished within 3 intervals.
- **Dashboard:** one Grafana overview in ops/dashboards, loaded by the optional `observability` Compose profile (collector, Prometheus, Grafana, Jaeger).

**Done when:** one asset's full lifecycle can be traced from upload to `ready` in logs and traces, and the metrics endpoint shows every listed series.

---

## Task 16 — End-to-end, failure testing and hardening

**Goal:** Prove the system survives real-world failure before production.

**Architectural decisions** (ADR 027, docs/e2e.md, docs/security.md, docs/load-testing.md)
- **E2E suite** (`npm run test:e2e`) on its own Compose stack: the api and the worker from the **built images**, their own PostgreSQL, Redis and MinIO, a Toxiproxy; a fake Main, a fake Cloudflare Queues API and a Node edge stub in the test process. Short generated media. Tiers: every PR a smoke run (one document + one ~10 s video, plus the response scan); nightly and before each release every flow (video, document, image, generic file) and every failure scenario; by hand the real R2 and Cloudflare checks.
- **The edge's rules in one package** (`edge/shared`: token verification, path and scope rules, request handling), used by the Cloudflare Worker (R2, Cache API, KV) and the Node edge stub (S3 client, MinIO). The Worker keeps its workerd suite.
- **Failure scenarios** (nightly, short windows in the E2E stack only): kill the worker mid-transcode; restart PostgreSQL mid-job; FLUSHDB on Redis; Main down (delivered after recovery; dead events replayed); duplicate object events; a token expiring during playback (renewed through Main); an abandoned upload; a full worker disk; storage connections reset mid-download and mid-upload (Toxiproxy). Expected outcomes and nightly results in PROJECT.md.
- **Provider check:** R2 is the only production provider; MinIO is the stand-in for local, CI and E2E. The R2 storage contract tests and one E2E flow by configuration only, ready to run, gated by credentials, run by hand.
- **Load tests** (k6, `ops/load/`, staging or local only, never production; the first run is a recorded baseline): create-upload + complete at 50 req/s (p95 target < 300 ms); documents per minute per worker and queue wait; a 2 h 1080p lecture and a 1 h 4K HDR source per worker size; 1,000 webhook events/min (outbox lag < 10 s); edge cache hit rate and storage reads (needs the real edge). A capacity sheet in docs/capacity.md.
- **Security review:** on every PR a dependency audit (fails on high/critical), a secrets scan (gitleaks), an image scan (Trivy), a test that every route rejects unauthenticated calls (health excepted), and a test that no response holds storage keys or credentials (presigned upload URLs checked: short-lived, one upload). Hardened images (non-root, read-only root filesystem but the temp volume, no capabilities, egress limited). A manual checklist (docs/security-checklist.md) per release. An external penetration test of the whole platform recommended before the public launch.
- **Real Cloudflare (pending manual checks):** the R2 events test, the real-zone Worker checks, the R2 provider check and the edge load measurements. The video pipeline stays off in production until they pass.

**Done when:** every failure scenario passes against the built images, the security checks run on every PR, the load baseline and capacity sheet are recorded in `docs/`, and the real-Cloudflare checks are ready to run with a release checklist.

---

## Milestones

| Milestone | Tasks | Outcome |
|---|---|---|
| M1: Skeleton | 1–4 | Service runs, talks to Main securely, file access is provider-neutral |
| M2: Uploads work | 5–7 | Files upload, and completion is verified against storage (never trusting the client). Job system is reliable. |
| M3: Media ready | 8–10 | Documents, images and videos are processed into playable HLS |
| M4: Integrated | 11–12 | Main is notified reliably, and playback is secure and cached |
| M5: Production-ready | 13–16 | Lifecycle, self-healing, observability, proven by failure tests |
