# Project Context — Course Academy Streaming Service

> **Read this first.** This file explains *what* we are building and *why*.
> The build order is in `streaming-service-plan.md`. Coding conventions are in the existing skills.
> If this file and the plan disagree, stop and ask. Don't guess.

---

## 1. The product in one paragraph

**Course Academy** is an online learning platform (LMS). Instructors create courses made of sections. Each section holds lesson videos and documents (PDF, DOCX, PPTX). A course can also have course-level materials (PDF, slides, worksheets, or external links). Students buy or enroll in courses and then watch videos and download materials. Some videos are marked **free preview** and can be watched without enrolling.

The **Streaming Service** is the backend that handles every uploaded file: receiving it, checking it, converting videos into a streamable format, storing everything privately, and making delivery secure and cacheable. It is a separate service so that heavy media work never affects the main LMS.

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
       validation → metadata_extraction → [video: transcoding (one child job per rendition)
       → hls_packaging → thumbnail_generation] → finalizing
  → outputs are written to storage under outputs/{assetId}/v{profileVersion}/...
  → asset: ready   (or failed with errorCode after the final retry)
  → outbox event → webhook to Main
Main marks the record ready. The instructor can now publish it.
```

### 5.3 Video playback

```
1. Student clicks play. Angular → Main.
2. Main checks enrollment, preview status or instructor grant, and that the asset is ready (known from webhooks).
3. Main signs a delivery token LOCALLY with the shared signing key (no call to Streaming)
   and returns: https://<media-domain>/play/{assetId}/{token}/master.m3u8
4. The player loads the master playlist. All playlist entries are RELATIVE, so every
   rendition playlist and segment request carries the same token in its path.
5. The edge verifier checks the token (signature, expiry, assetId match), removes the token
   from the cache key, serves from the edge cache, and reads from storage on a miss.
6. If the token expires mid-session, the edge returns 403, the player asks Main for a new URL, and playback resumes.
```

Streaming's API is **not** on the playback path. A fallback `playback-sessions` endpoint exists for special cases.

### 5.4 Document and material download

Same as playback, with scope `download`: `https://<media-domain>/download/{assetId}/{token}/{filename}`. The edge sets `Content-Disposition`.

### 5.5 Replacing an asset

1. Main starts a new upload, which creates a new asset. The old asset stays live.
2. When the new asset is `ready`, Main switches its record to the new `assetId`, then detaches the old one.
3. The old asset is deleted, either by Main's request or by garbage collection of unattached assets.

### 5.6 Deletion

1. Main checks that nothing references the asset, then calls delete.
2. Streaming sets the asset to `deleting` and runs a background job that deletes every object under its prefixes in batches.
3. Streaming sets `deleted`, sends the event, and returns `202`. Repeating the delete does nothing.

Streaming refuses to delete an attached asset unless the request says `force`.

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
| Attach / detach | Record whether an LMS record uses the asset. |
| Delete | Coordinated deletion (`202`, idempotent). |
| Retry | Admin: re-queue a failed asset. |
| Playback / download session | Fallback token issue. Normally Main signs tokens itself. |
| Webhook replay | Admin: re-send events by time range or by asset. |

- **Auth:** a service-to-service credential (short-lived signed service token, or mTLS at the ingress). Never a user JWT.
- **Correlation:** an `X-Correlation-Id` sent by Main is passed through logs, jobs and webhooks.
- **Errors:** a stable `errorCode`, a message and a `correlationId`.

### 7.2 Streaming → Main (webhooks)

Event types: `asset.uploaded`, `asset.processing.started`, `asset.processing.progress` (coarse only), `asset.processing.completed`, `asset.processing.failed`, `asset.expired`, `asset.deleted`.

Envelope fields: `eventId`, `eventType`, `schemaVersion`, `occurredAt`, `assetId`, `assetVersion`, and `data` (status, type, metadata such as duration and dimensions, which outputs exist, `errorCode` on failure).

Delivery guarantees:
- **At-least-once.** Main deduplicates by `eventId`.
- **Ordered per asset.** Main also ignores any event whose `assetVersion` is not newer than what it has.
- Signed with HMAC-SHA256 over `timestamp.rawBody`, with key-id and timestamp headers. Main rejects events older than about 5 minutes.
- Retries use exponential backoff with jitter for about 24 hours. After that the event is marked dead and can be replayed.

### 7.3 Storage → Streaming (object events)

- Source: storage event notifications delivered through a queue (today R2 → Cloudflare Queue, consumed by HTTP pull in the worker). Local dev runs with no event source (ADR 017).
- Role: a **backup trigger for single PUTs only**. The complete call from Main is the primary trigger. Events never complete a multipart upload.
- Handling: dedupe (inbox) → `confirmUpload` → acknowledge **only after the DB commit**.
- The system must still be correct if this event source is turned off completely.

### 7.4 Delivery token (spec owned by Streaming)

- Claims: `assetId` (or path prefix), `scope` (`play` | `download`), `exp`, `kid`, and optionally `sub`.
- HMAC-signed and placed in the URL **path**: `/{scope}/{assetId}/{token}/{path}`.
- Lifetime comes from config (hours, not minutes). Renewal goes through Main.
- Keys rotate by `kid`. Verifiers accept the current and previous key.
- The spec must be simple enough to re-implement on any CDN edge.

---

## 8. Non-functional requirements

| Requirement | What it means here |
|---|---|
| **Asynchronous** | API calls only record and enqueue. All heavy work runs in workers. |
| **Queue-based** | Storage events arrive through a queue. Processing runs on a job queue, with separate queues per workload (`video`, `document`, `image`, `webhooks`, `maintenance`). |
| **Automatic retry** | Queue messages, jobs and webhooks all retry with exponential backoff and jitter, and have a final-failure path. |
| **Failsafe** | Idempotent handlers and steps. The DB is the source of truth. Transactional outbox. Recovery from stalled or dead workers. Job timeouts. Scheduled reconcilers. Processing can resume from checkpoints. |
| **Platform-agnostic** | Every vendor sits behind a port. Moving R2 to S3, BullMQ to SQS, or Cloudflare to CloudFront must not touch domain or application code. |
| **Secure** | Private storage. Short-lived upload URLs. Token-checked delivery covering every segment. File type verified from bytes. All internal routes authenticated. No storage credentials ever reach clients. |
| **Cache-friendly delivery** | Outputs are immutable, with long cache headers. The token is kept out of the cache key. Playlists use relative URIs. |
| **Isolated** | Own database and Redis. Never reads or writes Main's database. No shared schema. |
| **Observable** | Structured logs with correlation, asset and job IDs. Metrics for queue depth and age, step durations, failures by code, outbox lag and free disk. Traces across API → job → webhook. |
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
originals/{assetId}/source                          ← private original
outputs/{assetId}/v{profileVersion}/master.m3u8     ← video
outputs/{assetId}/v{profileVersion}/{rendition}/index.m3u8
outputs/{assetId}/v{profileVersion}/{rendition}/seg_{n}.m4s (+ init.mp4)
outputs/{assetId}/v{profileVersion}/{rendition}/video.mp4  ← encoded rendition (before packaging)
outputs/{assetId}/v{profileVersion}/audio/audio.m4a  ← the shared audio track
outputs/{assetId}/v{profileVersion}/poster.jpg
outputs/{assetId}/v{profileVersion}/thumbs/...
outputs/{assetId}/file/{safeFileName}               ← documents / files
outputs/{assetId}/images/{variant}.{ext}            ← image variants
```

Define the layout in one module. Main never sees or stores these keys.

---

## 12. Failure scenarios the system must survive

| Scenario | Expected behaviour |
|---|---|
| Browser closes after upload, before any "complete" call | The session expires and is cleaned up; the user uploads again. (A single PUT may still be confirmed by its object event, the backup trigger.) |
| Upload never happens | Session expires, the asset becomes `expired`, and any partial multipart upload is aborted |
| The same object event arrives twice | The inbox drops the duplicate, so only one job runs |
| A worker dies mid-transcode | Only that rendition's job is re-queued once its lock expires; the other renditions keep their results (ADRs 018, 020) |
| A worker runs short of disk | The video job waits in the queue without using an attempt; after 6 h it fails with `INSUFFICIENT_WORKER_DISK` and an alert |
| A job hangs | Its timeout aborts the work (child processes are killed) and the attempt fails with `PROCESSING_TIMEOUT`; it is retried if attempts remain |
| Redis is flushed | The reconciler re-enqueues `queued`/`processing` assets from the DB |
| A job keeps failing | After the final retry the asset is `failed` with an `errorCode`, Main is notified, and an admin can retry |
| Main is down for hours | Webhooks retry. Dead events can be replayed, and Main's own reconciler can batch-get statuses. |
| A token expires mid-video | The edge returns 403, the player renews through Main, and playback continues |
| Main's DB save fails after the upload | The asset is never attached, so garbage collection deletes it after N days |
| A disguised file (e.g. an executable renamed to `.pdf`) | Validation reads the bytes and fails on the first attempt: `TYPE_NOT_ALLOWED` for a known type that isn't allowed, `UNSUPPORTED_FILE_TYPE` for unknown bytes (ADR 019) |
| A file declared with the wrong type (a PNG uploaded as JPEG) | Passes if the real type is allowed; `detectedContentType` records it, and delivery uses it |
| A worker's disk is too small for a big source | Disk-based admission stops that worker taking the job, so another worker or a later retry does it |

---

## 13. Open questions (ask before assuming)

- Final file-size limits per asset type, and the exact allowed MIME types per LMS context (Main decides policy; Streaming enforces config).
- The encoding ladder for profile v1 (renditions, bitrates, segment length).
- Retention of originals after processing (keep forever, or move to cold storage after N days).
- Whether image variants and the thumbnail strip are needed at launch.
- The garbage-collection window for unattached assets (default suggestion: 7 days).
- Default delivery token lifetime (suggestion: video duration plus a buffer, capped at a few hours).

---

## 14. How to use this file with the plan

- `streaming-service-plan.md` lists the 16 tasks in build order. Each task points back to the decisions here.
- Before starting a task, re-read the sections it touches (states → §6, contracts → §7, failure → §12).
- If a task's outcome would break a rule in §2 (ownership), §8 (non-functional) or §9 (decisions), stop and raise it instead of working around it.