# 016 — Upload sessions: upload mode, completion and crash safety

- Status: accepted
- Date: 2026-11-29
- Task: 5 (README §5.1, plan Task 5)
- Amends: README §4.1 item 2, §5.1, §7.1, §7.3, §9 D3 and §12; plan Tasks 6 and 14

## Context

The browser uploads directly to storage with presigned URLs (D2). We follow the common
direct-to-storage pattern: **the browser triggers completion, and the server checks it against
storage.** This replaces "the system must never depend on the browser reporting completion".
An upload whose completion is never reported is abandoned and expires.

## 1. Upload policy

Each asset type has a maximum size and a list of allowed MIME types, all config values:

| Type | Max size | Allowed types | Variables |
|---|---|---|---|
| video | 20 GiB | `video/*` | `UPLOAD_VIDEO_MAX_SIZE`, `UPLOAD_VIDEO_CONTENT_TYPES` |
| document | 200 MiB | PDF, DOCX, PPTX | `UPLOAD_DOCUMENT_*` |
| image | 50 MiB | JPEG, PNG, WebP | `UPLOAD_IMAGE_*` |
| file | 2 GiB | any (`*/*`) | `UPLOAD_FILE_*` |

- **Units:** sizes take bytes or binary units (`64MiB`, `20GiB`). `MB` is refused rather than
  guessed.
- **Hints only:** the declared type and size are checked here, and again against storage on
  completion (size) and the real bytes in Task 8 (type).
- **Errors:** a violation is `422 UPLOAD_TOO_LARGE` or `422 CONTENT_TYPE_NOT_ALLOWED`, with
  the limit or the allowed types in `details`. Both are deterministic, so the idempotency
  layer stores and replays them.

## 2. Upload mode

| Declared size | Mode | Returned at creation |
|---|---|---|
| ≤ `UPLOAD_MULTIPART_THRESHOLD` (64 MiB) | one presigned PUT | `url`, `headers`, `expiresAt` |
| above it | multipart, `UPLOAD_PART_SIZE` (64 MiB) parts | `partSizeBytes`, `partCount` |

- **Fixed at creation:** the plan (mode, part size, part count) is stored on the session, so a
  config change never alters an upload in progress.
- **Part URLs on demand:** they are signed in batches of up to 20 (`POST …/parts`). A single
  PUT's URL is renewed with `POST …/url`.
- **URL lifetime:** every URL lives `UPLOAD_URL_TTL_SECONDS` (1 h), capped at the session's own
  expiry. The session lives `UPLOAD_SESSION_TTL_SECONDS` (24 h).
- **Startup checks:** the part size must be 5 MiB – 5 GiB. The threshold must be ≤ 5 GiB.
  Every type's limit must fit in 10 000 parts.
- **Exact size on a single PUT:** the URL signs `Content-Type` and `Content-Length`, so storage
  refuses a body of another type or size.
- **Uploads go to the provider's own endpoint** (e.g. `<account>.r2.cloudflarestorage.com`),
  never a Cloudflare-proxied custom domain. The proxy rejects bodies over 100 MB on Free and
  Pro plans.
- **The one exception to "responses never contain storage URLs":** the presigned URL contains
  the object key in its path. Main must pass it to the browser unchanged and must not store
  it or parse it.

## 3. Completion flow

```
browser ──PUT(s)──► storage
browser ──"done"──► Main ──POST /internal/v1/uploads/{uploadId}/complete──► Streaming
```

`complete` is the **normal, required trigger for both modes**. Nothing the client reports is
trusted:

- **Single PUT:** HEAD the object, check its size against the session, then `ConfirmUpload`.
- **Multipart:**
  1. ListParts on storage. Parts 1…partCount must all be present, each at its planned size.
     The request body is ignored; ETags or sizes sent by the client never count.
  2. CompleteMultipartUpload with **storage's** parts list.
  3. `ConfirmUpload`, which HEADs the resulting object.
- **`ConfirmUpload`** runs in one transaction: session `completed`, asset `uploaded`, a
  `ProcessingJob`, asset `queued`. Each status change writes an outbox event. Enqueueing the
  job is Task 7.
- **Failed checks change nothing.** `409 INCOMPLETE_UPLOAD` lists `missingPartNumbers`;
  `422 UPLOAD_SIZE_MISMATCH` names the part. The browser uploads what's missing (re-uploading a
  part replaces it), and Main calls `complete` again.
- **Idempotent:**
  - A repeated call on a completed session returns the same body.
  - Of two concurrent calls, the asset's optimistic version check lets exactly one commit, and
    the other reads the result back.
  - Inside the transaction the asset is read **before** the session. Under READ COMMITTED each
    query sees the latest commit. In the other order, the loser could see an `open` session
    with an already `queued` asset, and fail with `INVALID_STATE_TRANSITION` instead of
    returning the result. The expiry sweep reads in the same order.
  - If storage already completed the upload (a crash before the DB commit, or a concurrent
    call), ListParts reports it gone and `ConfirmUpload` checks the object instead.
- **Backup trigger, single PUT only:** in Task 6, the storage "object created" event also calls
  `ConfirmUpload`. Its idempotency makes the double trigger harmless.
- **No auto-completion:** nothing ever completes a multipart upload that nobody called
  `complete` for. Not the event, not a reconciler. Such an upload is abandoned, and the user
  uploads again.

## 4. Expiry

- **Closed at the TTL:** past `expiresAt`, a session refuses completion and URLs
  (`409 UPLOAD_EXPIRED`), even before any sweep has run.
- **`ExpireUploadSessions`** handles open sessions past TTL + `UPLOAD_EXPIRY_GRACE_SECONDS`
  (5 min). It is scheduled in Task 14.
  1. It aborts **every** multipart upload for the key, including orphans whose id was never
     recorded.
  2. It deletes any object at the key.
  3. In one transaction, it sets the session and the asset to `expired`, with an
     `asset.expired` outbox event.
- **Order and races:** storage is cleaned first, so a crash leaves the session open, and the
  next run repeats the idempotent cleanup. The grace period keeps the sweep away from a
  completion that started just before the TTL on a host with a slightly slow clock.
- **Second safety net:** a storage lifecycle rule on the originals bucket aborts incomplete
  multipart uploads after 3–7 days. It is infrastructure config per provider, not app code
  (`docs/storage-providers.md`).

## 5. Crash safety of create-upload (no duplicate assets)

**Decision:** keep ULID asset ids, and look up by key, enforced by the database. The asset id
is **not** derived from the idempotency key.

- **The key is stored:** the session holds the create request's `Idempotency-Key` and the
  caller (`created_by`, the token's `sub`), under `UNIQUE (created_by, idempotency_key)`.
- **Order of operations:**
  1. One transaction creates the asset (`pending_upload`) and the session, without a storage
     upload id.
  2. Multipart only: CreateMultipartUpload on storage, then a compare-and-set saves its id on
     the session (`WHERE storage_upload_id IS NULL`).
  3. The idempotency layer stores the response.
- **A retry with the same key finds the session by the key.** If the upload id is missing
  (a crash between steps 1 and 2), step 2 runs now. The answer is the same asset and session.
  A single PUT gets a freshly signed URL.
- **Concurrent creates with one key:** the idempotency lock answers `409 IDEMPOTENCY_KEY_IN_USE`.
  If it is ever bypassed, the unique constraint lets one insert win, and the losers return the
  winner's session. Racing step-2 callers abort their own upload and use the recorded one.
- **An orphaned multipart upload** comes from a crash after storage created it but before its
  id was saved. The expiry sweep removes it (it aborts every upload for the key), and the
  lifecycle rule is the backstop.
- **Reused keys:** a key reused for a different file (type, name, content type or size) after
  the idempotency record expired is caught by comparing with the session, and answers
  `422 IDEMPOTENCY_KEY_REUSED`.

## 6. Domain errors on idempotent routes

`@nestjs/idempotency` decides what to store from the exception it sees. Only an
`HttpException` carries a status, so a `DomainError` looked like a 500 to it, and deterministic
domain 4xx (`UPLOAD_TOO_LARGE`) were never stored.

**Fix:** `@IdempotentCreate()` bundles `@Idempotent({ required: true })` with a route-scoped
interceptor. The interceptor runs inside the global idempotency interceptor and converts a
`DomainError` into the `ApiError` the global filter would render, using the same status table.
Replays therefore return the same `errorCode`, `message` and `details`. Every POST that creates
something uses `@IdempotentCreate()`.

## Consequences

- **Main must call `complete`.** A browser that closes before reporting completion loses the
  upload; the session expires, and the user uploads again.
- **New error codes in the contract:**
  - 404 `UPLOAD_NOT_FOUND`
  - 409 `UPLOAD_EXPIRED`, `UPLOAD_NOT_OPEN`, `UPLOAD_MODE_MISMATCH`, `INCOMPLETE_UPLOAD`
  - 400 `INVALID_PART_NUMBER`
  - 422 `UPLOAD_TOO_LARGE`, `CONTENT_TYPE_NOT_ALLOWED`, `UPLOAD_SIZE_MISMATCH`
- **One more storage permission:** `StoragePort` gained `abortAllMultipartUploads(location)`,
  so the credentials need ListMultipartUploads too.
- **Replayed URLs may be stale:** a replayed create response carries the original URL, which
  may have expired after an hour. Main renews it with `POST …/url` or `POST …/parts`.
