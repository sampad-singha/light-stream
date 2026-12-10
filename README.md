# Project Context — Course Academy Streaming Service

> **Read this first.** This file explains *what* we are building and *why*.
> The build order is in `streaming-service-plan.md`. Coding conventions are in the existing skills.
> If this file and the plan disagree, stop and ask. Don't guess.

---

## 1. The product in one paragraph

**Course Academy** is an online learning platform (LMS). Instructors create courses made of sections. Each section holds lesson videos and documents (PDF, DOCX, PPTX). A course can also have course-level materials (PDF, slides, worksheets, or external links). Students buy or enroll in courses and then watch videos and download materials. Some videos are marked **free preview** and can be watched without enrolling.

The **Streaming Service** is the backend that handles every uploaded file: receiving it, checking it, converting videos into a streamable format, storing everything privately, and making delivery secure and cacheable. It is a separate service so that heavy media work never affects the main LMS.

> **Integrating from Main?** Start with the [Main application integration guide](docs/main-app-integration.md) for authentication, every API route, uploads, webhooks, delivery and operational endpoints.

---

## 2. The system landscape

```
                     ┌──────────────────────────┐
   Browser (Angular) │  Instructor / Student UI │
                     └────────────┬─────────────┘
          user requests (JWT)     │        direct file upload / playback
                                  │        (temporary URLs, tokens)
                                  ▼
┌───────────────────────────────────────────┐      ┌─────────────────────────┐
│ Main App (.NET)                           │      │ Object Storage          │
│ LMS: users, courses, enrollment,          │      │ (R2 today; S3-compatible│
│ permissions, curriculum records           │      │  — must stay swappable) │
└──────────┬───────────────────▲────────────┘      └───▲───────────┬─────────┘
           │ internal REST     │ signed webhooks       │           │ "object created"
           │ (service auth)    │                       │           │ events (queue)
           ▼                   │                       │           ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ Streaming Service (NestJS)  ← WE ARE BUILDING THIS                        │
│  api process: internal REST for Main                                      │
│  worker process: event consumers, job queue, pipelines, webhooks, sweeps │
│  own PostgreSQL + Redis (job queue)                                       │
└───────────────────────────────────────────────────────────────────────────┘
                                  │ writes processed outputs
                                  ▼
                     ┌──────────────────────────┐
                     │ CDN edge verifier        │  checks playback/download token,
                     │ (Cloudflare Worker today)│  serves from edge cache, falls
                     └──────────────────────────┘  back to storage on miss
```

### Who owns what

| Concern | Owner | Notes |
|---|---|---|
| Users, roles, login | Main | Streaming never sees end-user JWTs |
| Courses, sections, curriculum records | Main | Main stores `assetId` on its records |
| Enrollment, payment, preview rules | Main | **Streaming never decides who may watch** |
| Deciding if a user may upload, watch or download | Main | Every user action is authorized by Main first |
| Which asset belongs to which course or section | Main | Streaming only knows whether an asset is "attached" |
| The file itself (bytes, type, size) | Streaming | |
| Upload sessions and temporary upload URLs | Streaming | |
| Validation (real file type, size) | Streaming | Never trust browser-declared type or size |
| Processing (transcode, HLS, thumbnails, metadata) | Streaming | |
| Technical status of an asset | Streaming | Source of truth. Main keeps a copy for display. |
| Storage layout and object keys | Streaming | Main never stores storage paths or URLs |
| Delivery token format and verification | Streaming (spec + edge verifier) | Main may *sign* tokens using a shared key |

**The one-line rule:** Main decides *who may do what, and where the asset belongs*. Streaming decides *how the file is uploaded, processed, stored and delivered*.

---

## 3. Glossary

| Term | Meaning |
|---|---|
| **Main** | The .NET LMS application. It is the only client of Streaming's API. |
| **Asset** | One uploaded file and everything generated from it. Identified by `assetId` (prefix `ast_`). |
| **Asset type** | `video`, `document`, `image` or `file`. Decides the processing pipeline. |
| **Upload session** | A time-limited slot for uploading one asset's original file (`upl_`). |
| **Original** | The file exactly as uploaded. Private and never served directly to learners. |
| **Output** | Anything generated: renditions, HLS playlists and segments, thumbnails, image variants. |
| **Rendition** | One quality level of a video (e.g. 720p at a set bitrate). |
| **Encoding profile** | A versioned config listing the renditions and settings. Assets record which version produced them. |
| **HLS** | HTTP Live Streaming: a master playlist, one playlist per rendition, and small media segments. |
| **Object event** | A notification from storage that an object was created or deleted. |
| **Outbox** | A DB table of events to send to Main, written in the same transaction as the state change. |
| **Inbox** | A DB table of received external messages, used to drop duplicates. |
| **Attach / detach** | Main telling Streaming that an asset is now used, or no longer used, by an LMS record. |
| **Delivery token** | A signed, time-limited credential in the playback or download URL path, checked at the CDN edge. |
| **Edge verifier** | A small program at the CDN that checks delivery tokens and serves cached content. |
| **Reconciler / sweeper** | Scheduled jobs that find and fix stuck or inconsistent state. |

---

## 4. What the Streaming Service must do

### 4.1 Functional scope

1. **Create upload sessions** on Main's request: create an asset, return direct-to-storage upload instructions (single PUT or multipart), and set an expiry.
2. **Confirm finished uploads against storage.** The browser reports that it finished (through Main's "complete" call, required for both upload modes), and Streaming checks what storage actually holds. **Nothing the client reports about the upload (sizes, ETags) is trusted.** For single PUTs, storage object events are a backup trigger. An upload nobody completes is abandoned and expires (ADR 016).
3. **Validate** each uploaded file: the real type from its bytes, its size, and the policy for that asset type.
4. **Process** by type:
   - **video:** probe metadata, transcode to the profile's renditions (skip any above the source resolution), package as HLS (fMP4 segments), generate a poster and optional thumbnail strip, optionally extract audio.
   - **document:** validate and extract light metadata. No conversion.
   - **image:** validate, read dimensions, optionally generate resized versions.
   - **file:** validate and store only.
5. **Track state and progress** of every asset and job, and expose it to Main.
6. **Notify Main** of every status change through signed webhooks, delivered reliably.
7. **Support secure delivery:** define the delivery token format, provide signing (also usable by Main), and provide the edge verifier.
8. **Manage lifecycle:** attach and detach, safe deletion, garbage collection of unused assets, expiry of abandoned uploads.
9. **Heal itself:** scheduled reconciliation for every gap the event flow can leave.

### 4.2 Out of scope (do not build)

- User authentication, enrollment, payments, or any LMS business rule.
- Live streaming, live classes or meeting links. Those stay external URLs in Main.
- Handling external links (YouTube, websites). Main stores those as URLs, and they never become assets.
- Document conversion or preview rendering, unless a future task asks for it.
- DRM (Widevine/FairPlay). The design should leave room for it, but don't build it.
- A public API for browsers. Streaming's API is internal only.

---

## 5. End-to-end workflows

### 5.1 Upload (all asset types)

```
1. Instructor picks a file in Angular.
2. Angular → Main: "I want to upload X to section Y."
3. Main checks permission (e.g. courses.edit), section ownership, allowed type and size for that context.
4. Main → Streaming: create upload (fileName, declared contentType, declared size, assetType) + Idempotency-Key.
5. Streaming: create Asset(pending_upload) + UploadSession, and return upload instructions with an expiry.
   - small file → one presigned PUT URL
   - large file → multipart: part size and count. Part URLs are signed in batches on request.
6. Main → Angular: upload instructions. Main records a PendingUpload on its side.
7. Browser uploads bytes DIRECTLY to the storage provider's own endpoint (never a CDN-proxied
   domain). Neither API ever sees the bytes. Expired URLs are renewed through Main on demand.
8. Browser → Main → Streaming: complete (required, both modes). Streaming verifies against storage:
     - single PUT → head object → check size
     - multipart → ListParts (all parts, planned sizes) → CompleteMultipartUpload with
       storage's parts list (never the client's ETags or sizes)
   then confirmUpload: asset: uploaded → create job → asset: queued
     (one DB transaction + outbox events). Repeating complete returns the same result.
   If parts are missing, nothing changes: the browser uploads them and Main calls complete again.
9. Backup, single PUT only: storage emits an "object created" event to a queue; Streaming
   consumes it → dedupe → the same confirmUpload → acknowledge the message after the DB commit.
10. If complete never comes, the session expires: the multipart upload is aborted, any object is
    deleted, and the asset becomes expired. The user uploads again. Nothing auto-completes a
    multipart upload.
11. Main saves its curriculum record with the assetId and calls attach. The asset is not shown as ready yet.
```

### 5.2 Processing

```
Worker picks job from the queue for that type (video / document / image)
  → asset: processing
  → run pipeline steps; each completed step is checkpointed in the DB
       validation → metadata_extraction → [video: transcoding (one child job per rendition
       and one for audio, each encoded then packaged as HLS) → master_playlist → poster
       → thumbnails] → finalizing
  → outputs are written to storage under outputs/{assetId}/v{profileVersion}/...
  → asset: ready   (or failed with errorCode after the final retry)
  → outbox event → webhook to Main
Main marks the record ready. The instructor can now publish it.
```

### 5.3 Video playback

```
1. Student clicks play. Angular → Main.
2. Main checks enrollment, preview status or instructor grant, and that the asset is ready (known from webhooks).
3. Main signs a `play` delivery token LOCALLY with the shared signing key (no call to Streaming),
   valid for the video's duration + 1 h (1–6 h), and returns:
   https://<media-domain>/play/{assetId}/v{profileVersion}/{token}/master.m3u8
4. The player loads the master playlist. All playlist entries are RELATIVE, so every
   rendition playlist and segment request carries the same token in its path.
5. The edge verifier checks the token (signature, expiry, scope, assetId and profile version
   match) and the deny list, serves from the edge cache (keyed by the path WITHOUT the token),
   and reads from the private bucket on a miss.
6. If the token expires mid-session, the edge returns 403, the player asks Main for a new URL, and playback resumes.
```

Streaming's API is **not** on the playback path. Fallback `playback-sessions`, `view-sessions` and `download-sessions` endpoints sign the same tokens for special cases (ADR 023, docs/delivery.md).

### 5.4 Document and material download, image view

- **Download** (documents, generic files, images), scope `download`, 1 h: `https://<media-domain>/download/{assetId}/{token}/{filename}`. Main appends the original file name (with the real type's extension); the edge uses it only for `Content-Disposition` (RFC 6266, UTF-8 `filename*`). It is not in the token, the cache key or the storage lookup.
- **View** (an image, its variants, a video's poster), scope `view`, 24 h, inline: `https://<media-domain>/view/{assetId}/{token}/{file | images/{variant}.webp | v{n}/poster.jpg}`.

### 5.5 Replacing an asset

1. Main starts a new upload, which creates a new asset. The old asset stays live.
2. When the new asset is `ready`, Main switches its record to the new `assetId`, then detaches the old one.
3. The old asset is deleted, either by Main's request or by garbage collection of unattached assets.

### 5.6 References and deletion (ADR 024)

- Main **attaches** each record that uses an asset (`POST /assets/{id}/attach` with `{ refType, refId }`) and **detaches** it when it stops. Both are idempotent per record; "attached" = at least one reference.
- **Delete:** `DELETE /assets/{id}` answers `202` at once and the asset becomes `deleting` (any state but `deleting`/`deleted`, processing included). A background job then:
  1. waits until the asset's running processing stops (each job sees `deleting` and kills its FFmpeg; at most 15 min),
  2. adds it to the edge deny list,
  3. deletes every object under its prefixes, in batches,
  4. in one transaction removes its outputs, jobs and references, sets `deleted`, and writes `asset.deleted`.
- Repeating the delete answers the same `202`. The asset row stays 90 days as a tombstone (`GET` says `deleted`), then is purged.
- An attached asset needs `force=true` and the `streaming:admin` scope (otherwise `409 ASSET_ATTACHED` / `403`).
- **Garbage collection:** unattached `ready`/`failed` assets are deleted 7 days after the later of their last status change and last detach; unattached `expired` ones at once. A dry-run mode logs instead of deleting; it is on for the first production week.

---

## 6. Asset state machine

```
pending_upload ──(object confirmed)──► uploaded ──(job created)──► queued
      │                                                              │
      └──(session TTL passed)──► expired                             ▼
                                                                processing
                                                                ┌────┴────┐
                                                                ▼         ▼
                                                              ready     failed ──(admin retry)──► queued
                                                                │         │
                                                                └────┬────┘
                                                                     ▼
                                                                 deleting ──► deleted
```

Every status except `deleting` and `deleted` can also go to `deleting` (pending_upload, uploaded, queued, processing and expired included): running work is cancelled first. Nothing leaves `deleting` except `deleted`, and `deleted` is final (a tombstone).

Rules:
- Status changes go only through one domain method that rejects transitions not on the diagram.
- Each change increments `Asset.version` (optimistic concurrency) and writes an outbox event in the same transaction.
- `ready` is the only state in which delivery is allowed.

---

## 7. Communication contracts (conceptual)

These are the shapes to aim for. The OpenAPI spec generated in Task 4 is the official contract with Main.

### 7.1 Main → Streaming (internal REST, `/internal/v1`)

| Operation | Purpose |
|---|---|
| Create upload | Create asset and session, return upload instructions. Requires `Idempotency-Key`. |
| Sign upload parts | Return presigned URLs for a batch of multipart part numbers. |
| Renew upload URL | A fresh presigned PUT for a single-PUT upload. |
| Complete upload | Required once the browser finishes: verify against storage, then queue processing. Idempotent. |
| Get asset / batch get | Technical status, metadata and available outputs. Used by Main's own reconciler. |
| Attach / detach | Record that one of Main's records (`refType`, `refId`) uses the asset, or no longer does. Idempotent per record. |
| Delete | Coordinated deletion (`202`, idempotent). An attached asset needs `force` and the admin scope. |
| Retry | Admin: process a failed asset again, from the start. |
| Playback / view / download session | Fallback token issue. Normally Main signs tokens itself. |
| Block asset | Admin: refuse an asset at every edge within about a minute (deny list), whatever tokens are out. |
| Webhook replay | Admin: re-send events by time range or by asset. |
| Admin views | Admin: one asset's history (jobs, steps, tasks, references, webhook deliveries), assets by status or `errorCode`, queues, the outbox, maintenance status and run-now (ADR 026). |

- **Auth:** a service-to-service credential (short-lived signed service token, or mTLS at the ingress). Never a user JWT.
- **Correlation:** an `X-Correlation-Id` sent by Main is passed through logs, jobs and webhooks.
- **Tracing:** a W3C `traceparent` sent by Main is continued through the API, the queue job and the webhook, which carries it back (ADR 026).
- **Errors:** a stable `errorCode`, a message and a `correlationId`.

### 7.2 Streaming → Main (webhooks)

Event types: `asset.uploaded`, `asset.processing.started`, `asset.processing.completed`, `asset.processing.failed`, `asset.expired`, `asset.deleted`. There is no progress event: Main polls `GET /assets/{id}` for a progress bar.

Envelope fields: `eventId`, `eventType`, `schemaVersion`, `occurredAt`, `assetId`, `assetVersion`, and `data`: `status` and `assetType`, plus `errorCode` and `errorMessage` on failure, and the ready facts (duration, dimensions, which outputs exist) on completion. Never a full asset snapshot, storage keys or URLs.

Delivery guarantees (ADR 022, docs/webhooks.md):
- **At-least-once.** Main deduplicates by `eventId`.
- **No strict ordering.** Events are sent in creation order, best effort; no asset's events wait for another's. Correctness comes from Main ignoring any event whose `assetVersion` is not newer than the one it stored. A dead event never blocks later ones.
- Signed with HMAC-SHA256 over `timestamp.rawBody` (`X-Streaming-Signature: v1=…`), with `X-Streaming-Key-Id` and `X-Streaming-Timestamp` headers, re-signed on every attempt. Main rejects a timestamp more than 5 minutes off.
- Any 2xx is delivered; 400, 410 and 422 make the event dead at once; everything else retries (10 s, 30 s, 1 min, 5 min, 15 min, 30 min, then hourly, with jitter) for 24 hours, honouring `Retry-After` on 429 and 503. Then the event is dead, alerted on, and can be replayed (`POST /internal/v1/admin/events/replay`, same `eventId`).

### 7.3 Storage → Streaming (object events)

- Source: storage event notifications delivered through a queue (today R2 → Cloudflare Queue, consumed by HTTP pull in the worker). Local dev runs with no event source (ADR 017).
- Role: a **backup trigger for single PUTs only**. The complete call from Main is the primary trigger. Events never complete a multipart upload.
- Handling: dedupe (inbox) → `confirmUpload` → acknowledge **only after the DB commit**.
- The system must still be correct if this event source is turned off completely.

### 7.4 Delivery token (spec owned by Streaming)

- Format: `v1.{base64url(JSON claims)}.{base64url(HMAC-SHA256 over "v1." + claimsPart)}`. Spec and shared test vectors: ADR 023 §1, `docs/delivery-token-vectors.json`.
- Claims: `aid` (asset id), `scp` (`play` | `view` | `download`), `pv` (profile version, play only), `exp` (unix seconds), `kid`, optional `sid` (a random session id only Main can map to a user). **No user id.**
- Placed in the URL **path**: `/play/{assetId}/v{pv}/{token}/{path}`, `/view/{assetId}/{token}/{path}`, `/download/{assetId}/{token}/{fileName}`. The token's `aid` (and `pv`) must match the path.
- Lifetimes from config: play = duration + 1 h (1–6 h), view 24 h, download 1 h. The edge allows 60 s of skew and refuses tokens expiring more than 24 h ahead. Renewal goes through Main.
- One delivery key set per environment, separate from other keys. Signers use one current `kid`; the edge accepts the current and previous key.
- Revocation: short lifetimes plus a deny list by asset id at the edge (Workers KV), written by Streaming.
- The spec is simple enough to re-implement on any CDN edge; the default verifier is a Cloudflare Worker (`edge/cloudflare-worker`).

---

## 8. Non-functional requirements

| Requirement | What it means here |
|---|---|
| **Asynchronous** | API calls only record and enqueue. All heavy work runs in workers. |
| **Queue-based** | Storage events arrive through a queue. Processing runs on a job queue, with separate queues per workload (`video`, `document`, `image`, `maintenance`). Webhooks are sent from the outbox table by a polling dispatcher. |
| **Automatic retry** | Queue messages, jobs and webhooks all retry with exponential backoff and jitter, and have a final-failure path. |
| **Failsafe** | Idempotent handlers and steps. The DB is the source of truth. Transactional outbox. Recovery from stalled or dead workers. Job timeouts. Scheduled reconcilers. Processing can resume from checkpoints. |
| **Platform-agnostic** | Every vendor sits behind a port. Moving R2 to S3, BullMQ to SQS, or Cloudflare to CloudFront must not touch domain or application code. |
| **Secure** | Private storage. Short-lived upload URLs. Token-checked delivery covering every segment. File type verified from bytes. All internal routes authenticated. No storage credentials ever reach clients. |
| **Cache-friendly delivery** | Outputs are immutable, with long cache headers. The token is kept out of the cache key. Playlists use relative URIs. |
| **Isolated** | Own database and Redis. Never reads or writes Main's database. No shared schema. |
| **Observable** | Structured logs with correlation, asset and job IDs. Metrics for queue depth and age, step durations, failures by code, outbox lag and free disk. Traces across API → job → webhook. Alert rules and a dashboard in the repo (ADR 026, docs/observability.md). |
| **Independently scalable** | `api` and `worker` scale separately. Worker concurrency per queue and disk-based admission come from config. |

---

## 9. Key architectural decisions (summary and rationale)

| # | Decision | Why |
|---|---|---|
| D1 | Separate service with its own DB, joined to Main only by `assetId` | Media work is heavy and on a different scaling curve. It keeps LMS failures and media failures apart. |
| D2 | Browser uploads directly to storage with presigned URLs | Large files never pass through either API. |
| D3 | The browser triggers completion (through Main's complete call), and Streaming verifies it against storage; object events back up single PUTs | The standard direct-to-storage pattern. Storage is the source of truth: the client only says when to look. An upload nobody completes expires (ADR 016). |
| D4 | Hexagonal ports for storage, events, queue, transcoder, signer and publisher | Vendor portability (R2 ↔ S3, etc.) and testability against MinIO. |
| D5 | The DB is the truth, and queues carry intents only | Losing a queue must never lose work. Reconcilers can rebuild it. |
| D6 | Transactional outbox for webhooks, and an inbox for incoming events | No lost or duplicate side effects across a crash. |
| D7 | `assetVersion` on every event | Main can safely ignore out-of-order or duplicate events. |
| D8 | Checkpointed pipeline steps, one child job per rendition | Retries resume, renditions fail and retry on their own, work runs in parallel. |
| D9 | Versioned encoding profiles, with outputs under `v{n}/` | The library can be re-encoded without breaking live playback. |
| D10 | HLS with fMP4 segments and relative playlist URIs | Broad player support, a path toward DASH/DRM, and it makes path tokens work. |
| D11 | Path-scoped HMAC delivery token checked at the edge, and Main signs it locally | Stateless, cacheable, covers every segment, and Streaming is off the playback path. |
| D12 | Token lifetime in hours, with player renewal | Long videos never break mid-session. |
| D13 | `api` and `worker` as separate processes from one codebase | A crashing FFmpeg job can't take down the API, and the two scale separately. |
| D14 | Attach/detach plus garbage collection of unattached assets | Prevents orphaned assets when Main's save fails after an upload. |
| D15 | A single-runner lock for scheduled jobs | Reconcilers run once, even with many worker instances. |
| D16 | OpenTelemetry behind ports; `/metrics` only on the health ports; alert rules and the dashboard in the repo | Vendor-neutral export (Prometheus or OTLP), metrics never on the port Main calls, and alerts reviewed like code (ADR 026). |
| D17 | E2E and failure tests on the built images; security checks on every PR; hardened images; real Cloudflare as a manual release gate | Every failure below is proven nightly against what ships, a leak or an unauthenticated route can't merge, and video reaches production only after the real-edge checks pass (ADR 027). |

When you make a new decision, add an ADR in `docs/adr/` and, if it is significant, a row here.

---

## 10. Default technology choices (swappable through ports)

| Concern | Default | Alternatives the design must allow |
|---|---|---|
| Runtime | Node.js + NestJS (TypeScript) | — |
| Database | PostgreSQL | — |
| Job queue | BullMQ + Redis | SQS, RabbitMQ, pg-boss |
| Object storage | Cloudflare R2 through an S3-compatible client | AWS S3, MinIO, GCS (S3 interop) |
| Object events (backup trigger) | R2 event notifications → Cloudflare Queue (HTTP pull) | S3 → SQS/EventBridge, or none (the complete call alone) |
| Transcoder | FFmpeg / FFprobe (local child process) | Managed transcoding services |
| Edge / CDN | Cloudflare Worker with the edge cache | CloudFront Functions, Fastly, Nginx `secure_link` |
| Local dev | Docker Compose: PostgreSQL, Redis, MinIO | — |

---

## 11. Object key layout (owned by Streaming)

```
originals/{assetType}/{assetId}/source              ← private original (by type: lifecycle rules per prefix)
outputs/{assetId}/v{profileVersion}/master.m3u8     ← video
outputs/{assetId}/v{profileVersion}/{rendition}/index.m3u8
outputs/{assetId}/v{profileVersion}/{rendition}/seg_{n}.m4s (+ init.mp4)
outputs/{assetId}/v{profileVersion}/audio/index.m3u8 | init.mp4 | seg_{n}.m4s  ← the shared audio track
outputs/{assetId}/v{profileVersion}/poster.jpg
outputs/{assetId}/v{profileVersion}/thumbs/sheet_{000}.jpg | thumbnails.vtt  ← scrubbing strip
outputs/{assetId}/file                              ← the delivered file of a document, generic file or image
outputs/{assetId}/images/{variant}.{ext}            ← image variants
```

Define the layout in one module. Main never sees or stores these keys. Storage lifecycle rules (abort stale multipart uploads after 3 days; video originals to infrequent access after 30 days) are provider configuration (docs/storage-lifecycle.md). The edge maps delivery paths to them (`/play/{assetId}/v{pv}/{token}/{path}` → `outputs/{assetId}/v{pv}/{path}`, `/view/{assetId}/{token}/{path}` → `outputs/{assetId}/{path}`, `/download/…` → `outputs/{assetId}/file`), so the delivered file has one fixed key, never a name (ADR 023). Every URI inside a playlist or the thumbnail WebVTT is relative. Encoded MP4s are never stored: each rendition job packages its own output as HLS (ADR 021).

---

## 12. Failure scenarios the system must survive

The scenarios that need the whole system run end to end against the built images every night (docs/e2e.md, ADR 027); the others are covered by the integration suite.

| Scenario | Expected behaviour |
|---|---|
| Browser closes after upload, before any "complete" call | The session expires and is cleaned up; the user uploads again. (A single PUT may still be confirmed by its object event, the backup trigger.) |
| Upload never happens | Session expires, the asset becomes `expired`, and any partial multipart upload is aborted |
| The same object event arrives twice | The inbox drops the duplicate, so only one job runs |
| A worker dies mid-transcode | Only that rendition's job is re-queued once its lock expires; the other renditions keep their results (ADRs 018, 020) |
| A worker runs short of disk | The video job waits in the queue without using an attempt; after 6 h it fails with `INSUFFICIENT_WORKER_DISK` and an alert |
| A job hangs | Its timeout aborts the work (child processes are killed) and the attempt fails with `PROCESSING_TIMEOUT`; it is retried if attempts remain |
| Redis is flushed | The maintenance timers don't depend on Redis. Within minutes the lost-work reconciler replaces every lost job with a new one that keeps its finished steps and renditions, and re-enqueues lost deletions; after 3 losses the asset fails with `PROCESSING_LOST` (ADR 025) |
| Two workers run the same scheduled job | A PostgreSQL lease lets one run it; a crashed holder's lease expires and another takes over |
| An upload landed but nobody confirmed it | Single PUT: the missed-upload job confirms it after 10 min. Multipart: never completed; it expires |
| Objects outlive their asset (a crash, a failed deletion) | The orphan sweep deletes asset folders with no live asset once their newest object is 24 h old |
| A job keeps failing | After the final retry the asset is `failed` with an `errorCode`, Main is notified, and an admin can retry |
| Main is down for hours | Webhooks retry. Dead events can be replayed, and Main's own reconciler can batch-get statuses. |
| A token expires mid-video | The edge returns 403, the player renews through Main, and playback continues |
| Main's DB save fails after the upload | The asset is never attached, so garbage collection deletes it after N days |
| A disguised file (e.g. an executable renamed to `.pdf`) | Validation reads the bytes and fails on the first attempt: `TYPE_NOT_ALLOWED` for a known type that isn't allowed, `UNSUPPORTED_FILE_TYPE` for unknown bytes (ADR 019) |
| A file declared with the wrong type (a PNG uploaded as JPEG) | Passes if the real type is allowed; `detectedContentType` records it, and delivery uses it |
| A worker's disk is too small for a big source | Disk-based admission stops that worker taking the job, so another worker or a later retry does it |
| The finalize job crashes midway (e.g. after the poster, while writing thumbnails) | The retry resumes at the first unfinished step: no duplicate outputs, and the `ready` event is written once (ADR 021) |
| A pipeline is switched off (e.g. video before its production rollout) | Uploads are still accepted; the jobs wait in the queue without using attempts and run once it is switched on (ADR 021) |

---

## 13. Open questions (ask before assuming)

- Final file-size limits per asset type, and the exact allowed MIME types per LMS context (Main decides policy; Streaming enforces config).
- The encoding ladder for profile v1 (renditions, bitrates, segment length).
- Retention of originals after processing (keep forever, or move to cold storage after N days).
- Whether image variants and the thumbnail strip are needed at launch.
- The garbage-collection window for unattached assets (default suggestion: 7 days).
- ~~Default delivery token lifetime~~ Decided in Task 12 (ADR 023): play = video duration + 1 h (1–6 h), view 24 h, download 1 h.

---

## 14. How to use this file with the plan

- `streaming-service-plan.md` lists the 16 tasks in build order. Each task points back to the decisions here.
- Before starting a task, re-read the sections it touches (states → §6, contracts → §7, failure → §12).
- If a task's outcome would break a rule in §2 (ownership), §8 (non-functional) or §9 (decisions), stop and raise it instead of working around it.