# Main application integration

This guide is for the Main LMS developers integrating with the Streaming Service. Main is the
only application client of the internal API. The browser uploads bytes directly to storage and
gets media from the delivery edge; it never calls the Streaming API.

The service owns file bytes, upload sessions, processing, technical asset state, storage layout
and delivery. Main owns users, authorization, curriculum records and the decision about who may
upload, watch or download. Main stores the returned `assetId`, but never a storage key or
storage URL.

## Contract and base URL

- API base URL: the environment's private Streaming API origin, for example
  `https://streaming.internal.example`. Do not expose it to browsers.
- API prefix: `/internal/v1`.
- The complete OpenAPI contract, including request/response schemas and error codes, is
  [openapi.json](openapi.json). It is also served at `GET /internal/v1/openapi.json` and requires
  a service token.
- The internal API's main port is `API_PORT` (3000 by default). Health and metrics ports are
  separate; do not expose them through the Main-facing API ingress.

## Authentication and request context

Every `/internal/v1/...` route requires `Authorization: Bearer <service-token>`. Main signs a
short-lived Ed25519 JWT (`alg: EdDSA`) using its private key; Streaming is configured with the
public key. Tokens use issuer `course-academy-main`, audience `streaming-service`, subject
`main-app`, and a space-separated `scope` claim. Main should cache a token until shortly before
expiry rather than sign one per request.

| Scope | Use |
|---|---|
| `streaming:internal` | Normal API calls |
| `streaming:admin` | Administrative routes and operations that require elevated privileges |

Scopes do not imply one another. A token used for both kinds of calls must include both. Keep
admin-token issuance in Main's privileged backend paths only. A missing/invalid token returns
401; an authenticated token missing a required scope returns 403. See
[service authentication](service-auth.md) for claims, skew, configuration and key rotation.

Send `X-Correlation-Id` on requests when Main has a request identifier. Send W3C `traceparent`
and, if present, `tracestate` to continue distributed traces. The service carries correlation
and trace context through jobs and outgoing webhooks.

Errors use a stable envelope:

```json
{
  "errorCode": "ASSET_NOT_FOUND",
  "message": "Human-readable explanation",
  "correlationId": "request-correlation-id",
  "details": {}
}
```

Branch on `errorCode` and HTTP status, not `message`. The service returns no storage paths or
credentials. The only URLs that contain storage presigning data are the short-lived upload
instructions, which Main must pass through only to the intended browser upload flow.

## Complete route inventory

Every route below is on `/internal/v1` and needs a service token unless marked otherwise.
Request and response bodies are defined by the linked [OpenAPI document](openapi.json).

### Uploads

| Method and route | Scope | Purpose |
|---|---|---|
| `POST /uploads` | `streaming:internal` | Create an asset and upload session; requires `Idempotency-Key`; returns direct-to-storage instructions (201). |
| `POST /uploads/{uploadId}/parts` | `streaming:internal` | Sign URLs for a batch of multipart part numbers (up to 20 per request). |
| `POST /uploads/{uploadId}/url` | `streaming:internal` | Renew the presigned PUT URL for a single-PUT upload. |
| `POST /uploads/{uploadId}/complete` | `streaming:internal` | Verify upload state against storage and queue processing; required for both upload modes. |

### Assets

| Method and route | Scope | Purpose |
|---|---|---|
| `POST /assets/batch-get` | `streaming:internal` | Fetch technical state for up to 100 asset IDs; useful for Main's reconciler. |
| `GET /assets/{assetId}` | `streaming:internal` | Fetch one asset's status, metadata and available output kinds. |
| `POST /assets/{assetId}/attach` | `streaming:internal` | Register a Main record reference (`refType`, `refId`); idempotent per reference. |
| `POST /assets/{assetId}/detach` | `streaming:internal` | Remove a Main record reference; idempotent per reference. |
| `DELETE /assets/{assetId}` | `streaming:internal` | Request asynchronous deletion (202); an attached asset needs `?force=true` and `streaming:admin`. |
| `POST /assets/{assetId}/retry` | `streaming:admin` | Reprocess a failed asset from the start (202). |

Asset status can be `pending_upload`, `uploaded`, `queued`, `processing`, `ready`, `failed`,
`expired`, `deleting` or `deleted`. Only `ready` assets may be delivered. A status change
increments `version`; compare this with webhook `assetVersion`. Asset responses intentionally
contain no storage keys or URLs.

### Delivery URL fallback

Main normally signs delivery tokens locally after authorizing the learner. These routes are
fallbacks for cases where Main has not implemented local signing; they return URLs signed by
Streaming's configured delivery signer.

| Method and route | Scope | Purpose |
|---|---|---|
| `POST /playback-sessions` | `streaming:internal` | Create a play URL for a ready video. Body: `assetId`, optional random `sessionId`. |
| `POST /view-sessions` | `streaming:internal` | Create view URLs for a ready image/variants or video poster. |
| `POST /download-sessions` | `streaming:internal` | Create a download URL for a ready document, file or image; optional `fileName`. |

All three require a ready and deliverable asset. A `sessionId`, if used, must be random and
must not contain a user ID, email or other personal data. See [delivery](delivery.md) for
token signing, expiry, edge paths and key rotation.

### Administrative and operational routes

These are not ordinary course-traffic routes. Restrict their use to trusted Main admin
backend paths and service tokens with `streaming:admin`.

| Method and route | Purpose |
|---|---|
| `GET /admin/assets` | List assets; filter by `status`, `type` or `errorCode`, paginate with `limit` and `cursor`. |
| `GET /admin/assets/{assetId}/history` | Inspect jobs, steps, tasks, references and webhook delivery history. |
| `POST /admin/events/replay` | Replay dead or sent webhook events. Filter by `assetId` or `from`/`to`, optionally `eventType`; `status` is `dead` (default), `sent` or `any`; `dryRun` counts only. |
| `GET /admin/outbox` | Inspect webhook events and delivery state; filter by `status`, `eventType` or `assetId`. |
| `POST /admin/assets/{assetId}/block` | Block delivery at the edge until the deny-list entry expires; body may include a `reason`. |
| `GET /admin/maintenance` | Inspect scheduled maintenance status and leases. |
| `POST /admin/maintenance/{job}/run` | Queue a maintenance run; body may include `dryRun` where supported. |
| `GET /admin/queues` | Inspect queue depth, oldest waiting job and failed counts. |
| `GET /openapi.json` | Retrieve the versioned OpenAPI document. |

`POST /admin/events/replay` keeps the original `eventId`; it does not bypass Main's dedupe.
Replay filters are limited to 10,000 events per call. Main must remove a previously processed
event's dedupe record before replaying a sent event it wants to apply again.

### Health and metrics (not Main API routes)

| Method and route | Authentication | Availability |
|---|---|---|
| `GET /health/live` | Public | API port and worker health port; liveness only. |
| `GET /health/ready` | Public | API port and worker health port; readiness, 503 when dependencies are unavailable. |
| `GET /metrics` | Public unless `METRICS_BEARER_TOKEN` is configured | API health port (`API_HEALTH_PORT`, 3002 by default) and worker health port (`WORKER_HEALTH_PORT`, 3001 by default), never `API_PORT`. Monitoring network only. |

The API port also serves health probes at the fixed `/health/...` paths. Main should use
readiness only for infrastructure health checks, not as a substitute for an asset-status query.

## Upload flow

1. Main authorizes the instructor, validates its own course/section rules and calls
   `POST /uploads` with a unique `Idempotency-Key`.
2. The request body is `assetType` (`video`, `document`, `image` or `file`), `fileName`,
   declared `contentType` and declared `sizeBytes`. These declarations are hints; Streaming
   checks policy at creation and later validates actual bytes and size.
3. Main returns the upload instructions to the browser. The browser sends the bytes directly to
   the storage URL using the exact method and headers returned. Do not proxy bytes through Main
   or Streaming.
4. For multipart uploads, request part URLs in batches with `POST /uploads/{uploadId}/parts`.
   If a single-PUT URL expires, request a new one with `POST /uploads/{uploadId}/url`.
5. After the browser finishes, Main must call `POST /uploads/{uploadId}/complete` for either
   mode. The service verifies what storage holds; client-reported sizes and ETags are not
   trusted. If a multipart completion reports missing part numbers, let the browser upload
   those parts and call complete again.
6. Save the returned `assetId` in Main's pending curriculum record. When the record is saved,
   call `POST /assets/{assetId}/attach` with its stable reference. If Main's save fails, do not
   attach; unattached assets are eventually collected.
7. Mark the curriculum item ready only after the
   `asset.processing.completed` webhook. For recovery or progress, query
   `GET /assets/{assetId}`; there is no progress webhook.

Example request sequence (replace the host and IDs):

```http
POST /internal/v1/uploads
Authorization: Bearer <service-token>
Idempotency-Key: course-asset-upload-<unique-operation-id>
Content-Type: application/json

{
  "assetType": "video",
  "fileName": "lesson.mp4",
  "contentType": "video/mp4",
  "sizeBytes": 104857600
}
```

Use the returned `upload.mode` to select the upload protocol. The API response distinguishes a
single `PUT` (`url`, exact `headers`, expiry) from multipart (`partSizeBytes`, `partCount`).

When replacing a file, upload and process the new asset first, switch Main's record to its new
ID once it is ready, then detach the old asset. Do not delete the old asset before the switch.
The service rejects deletion of attached assets unless the caller uses the admin force option.

## Outgoing webhooks to Main

Streaming sends `POST` requests to the single environment-specific `WEBHOOK_URL`. Main should
provide a stable HTTPS endpoint and accept the signed JSON envelope documented in
[webhooks.md](webhooks.md). Streaming does not expose a Main webhook receiver route: this
callback is hosted by Main.

### Verify and apply

1. Read the raw request body bytes. Before parsing JSON, look up the secret selected by
   `X-Streaming-Key-Id`, verify the timestamp is within five minutes, and compare the
   `X-Streaming-Signature` in constant time.
2. The signature is `v1=` plus lowercase hex HMAC-SHA256 using the UTF-8 shared secret over
   `` `${X-Streaming-Timestamp}.${rawBody}` ``. Each retry is signed with a fresh timestamp.
3. Dedupe by `eventId` (retain IDs for at least 30 days). Apply only when incoming
   `assetVersion` is newer than Main's stored version for that asset. Events can be duplicated
   or arrive out of order.
4. Commit the event and the resulting state change before returning 2xx. Ignore unknown fields
   so additive schema changes remain compatible.

The body envelope has `eventId`, `eventType`, `schemaVersion`, `occurredAt`, `assetId`,
`assetVersion` and `data`. Event types and their stable state changes:

| Event type | `data.status` | Additional `data` |
|---|---|---|
| `asset.uploaded` | `uploaded` | `assetType` |
| `asset.processing.started` | `processing` | `assetType` |
| `asset.processing.completed` | `ready` | `assetType` and ready metadata (video renditions/duration/dimensions; image variants/dimensions; document/file real `contentType` and `sizeBytes`) |
| `asset.processing.failed` | `failed` | `assetType`, stable `errorCode`, safe-to-display `errorMessage` |
| `asset.expired` | `expired` | `assetType` |
| `asset.deleted` | `deleted` | `assetType` |

Completion events never contain a full asset snapshot, storage key or storage URL. If Main
needs more technical state, fetch it from `GET /assets/{assetId}`. There is no progress event;
poll that route for a progress display.

### Headers and retry behavior

| Header | Meaning |
|---|---|
| `X-Streaming-Signature` | `v1=` plus HMAC-SHA256 signature of timestamp and raw body. |
| `X-Streaming-Timestamp` | Unix seconds for this delivery attempt. |
| `X-Streaming-Key-Id` | Shared-secret key identifier. |
| `X-Streaming-Event-Id` | Same event ID as the body; stable across retries/replay. |
| `X-Streaming-Event-Type` | Same event type as the body. |
| `X-Correlation-Id` | Correlation ID for the request/work that caused the event, or event ID if none. |
| `traceparent`, `tracestate` | W3C trace context; continue it while processing the event. |

The request timeout is 10 seconds. Return:

| Main response | Streaming behavior |
|---|---|
| Any 2xx | Mark delivered. |
| 400, 410 or 422 | Stop retrying; event becomes dead. Use only when the event will never be accepted. |
| 429 or 503 | Retry and honor `Retry-After`. |
| Other status, timeout, network failure or redirect | Retry; redirects are not followed. |

Retries use 10 seconds, 30 seconds, 1 minute, 5 minutes, 15 minutes, 30 minutes, then hourly
with ±20% jitter, for up to 24 hours after event creation. A dead event can be replayed by an
operator. `401`, `403` and `404` are retried and alert when repeatedly returned; check the
endpoint and accepted signing keys.

Configure Main to accept the current webhook key and, during rotation, the previous key.
Webhook HMAC keys are independent of service-token keys and delivery-token keys. Never log
request signatures, raw secrets or unredacted authorization data. See [webhooks.md](webhooks.md)
for reference verification code, full examples, key rotation and exact status handling.

Storage object-created notifications are a separate Streaming-internal backup trigger for
single-PUT uploads. They are not a Main webhook and do not replace Main's required upload
completion call.

## Delivery to learners

Main is responsible for learner authorization. Only after Main authorizes the request and
knows the asset is `ready` should it issue a delivery URL. Playback, image viewing and file
delivery happen at the delivery hostname, not through the Streaming API.

| Use | Delivery path | Scope | Typical lifetime |
|---|---|---|---|
| Video HLS playback | `/play/{assetId}/v{profileVersion}/{token}/master.m3u8` | `play` | Video duration + 1 hour, bounded to 1–6 hours |
| Image or video poster | `/view/{assetId}/{token}/file`, `/view/{assetId}/{token}/images/{variant}.webp`, or `/view/{assetId}/{token}/v{profileVersion}/poster.jpg` | `view` | 24 hours |
| Download document, file or image | `/download/{assetId}/{token}/{fileName}` | `download` | 1 hour |

Main can sign tokens locally using the delivery-token spec in [delivery.md](delivery.md) and
the shared [test vectors](delivery-token-vectors.json). Token claims include asset ID, scope,
expiry, key ID and (for play) profile version; an optional `sid` must be a random opaque session
ID, never a user identifier. Keep the delivery key in Main's secret store and rotate it
independently. The edge checks token validity and the asset deny list; on an expired URL, Main
authorizes again and issues a replacement.

## Main integration checklist

- Use service tokens only between Main's backend and the internal API; never expose them to the
  browser.
- Generate and reuse an `Idempotency-Key` for each create-upload operation; do not reuse that
  key for a different request.
- Send file bytes from the browser directly to the returned storage URL, then always call
  complete.
- Persist `assetId`, attach it to the saved Main record, and detach references that stop using
  it.
- Consume and verify outgoing webhooks from raw bytes; dedupe by `eventId`, gate updates on
  `assetVersion`, and acknowledge only after commit.
- Reconcile with batch-get or single-asset reads; do not depend on progress webhooks.
- Authorize every playback/download request in Main; issue short-lived delivery URLs only for
  ready assets.
- Never store or reconstruct Streaming object keys, and never put user identity in a delivery
  token.
