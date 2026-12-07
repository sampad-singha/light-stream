# Webhooks to Main

The Streaming Service tells Main about asset state changes by `POST`ing signed events to one
webhook URL per environment. This page is for **Main's developers**: how to receive, verify
and apply them. Decisions: [ADR 022](adr/022-webhooks-outbox-delivery.md).

## Summary

- **At-least-once.** The same event can arrive more than once. Dedupe by `eventId`.
- **No strict ordering.** Events are sent in creation order, best effort. Apply an event only
  if its `assetVersion` is newer than the version you stored for that asset.
- **Signed.** Verify the HMAC signature over the raw body before parsing it.
- **Your status code decides what happens next** (table below). Return 2xx only after the event
  is safely recorded.

## The request

```http
POST /webhooks/streaming HTTP/1.1
Content-Type: application/json
X-Streaming-Signature: v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd
X-Streaming-Timestamp: 1796472000
X-Streaming-Key-Id: wh-2026-12
X-Streaming-Event-Id: evt_01JDQ8Z5K3M4N5P6Q7R8S9T0VW
X-Streaming-Event-Type: asset.processing.completed
X-Correlation-Id: 0f7a2c1e-4b7d-4f61-9d0c-5e2b8a7c3d11
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01

{"eventId":"evt_01JDQ8Z5K3M4N5P6Q7R8S9T0VW","eventType":"asset.processing.completed",…}
```

| Header | Meaning |
|---|---|
| `X-Streaming-Signature` | `v1=` + hex HMAC-SHA256 of `` `${timestamp}.${rawBody}` `` |
| `X-Streaming-Timestamp` | unix seconds when this attempt was signed. **Every attempt is signed afresh**, so a retry is never stale |
| `X-Streaming-Key-Id` | which secret signed it |
| `X-Streaming-Event-Id` | same as `eventId` in the body; the same on every attempt and replay |
| `X-Streaming-Event-Type` | same as `eventType` in the body |
| `X-Correlation-Id` | the id of your request that caused the change (e.g. the upload's complete call; the processing events that follow it carry it too), or the event id when nothing from Main started it |
| `traceparent`, `tracestate` | W3C trace context (ADR 026): the trace of the change, so **continue it** when handling the event. Its trace id is the one Main sent with the request that started the work; absent for events written before Task 15 |

The request times out after 10 s. Redirects are not followed: give Streaming the final URL.

## Verify, then parse

1. Read the **raw body bytes**. Don't let a framework parse and re-serialize the JSON first:
   the signature is over the exact bytes sent.
2. Look up the secret by `X-Streaming-Key-Id` in **your set of accepted keys** (the current
   one, plus the previous one during a rotation). Unknown key id → `401`.
3. Reject a timestamp more than **5 minutes** from your clock, either way → `401`.
4. Compute `v1=` + hex HMAC-SHA256(secret, `` `${timestamp}.${rawBody}` ``), with the secret's
   UTF-8 bytes as the key, and compare it with the header in **constant time**
   (`crypto.timingSafeEqual`). Mismatch → `401`.
5. Only now parse the JSON.

Node.js:

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(rawBody: string, headers: Record<string, string>, secrets: Record<string, string>) {
  const secret = secrets[headers['x-streaming-key-id']];
  const timestamp = Number(headers['x-streaming-timestamp']);
  if (!secret || !Number.isInteger(timestamp)) return false;
  if (Math.abs(Date.now() / 1000 - timestamp) > 300) return false;
  const expected = Buffer.from(
    'v1=' + createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex'),
  );
  const received = Buffer.from(headers['x-streaming-signature'] ?? '');
  return received.length === expected.length && timingSafeEqual(received, expected);
}
```

Streaming's own reference implementation is `verifyWebhookSignature` in
src/lib/webhooks/webhook-signature.ts; its tests have a fixed vector.

## The body

```json
{
  "eventId": "evt_01JDQ8Z5K3M4N5P6Q7R8S9T0VW",
  "eventType": "asset.processing.failed",
  "schemaVersion": 1,
  "occurredAt": "2026-12-05T12:00:00.000Z",
  "assetId": "ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW",
  "assetVersion": 5,
  "data": {
    "status": "failed",
    "assetType": "video",
    "errorCode": "CORRUPT_FILE",
    "errorMessage": "The file is damaged or cannot be read."
  }
}
```

- `assetVersion` increases with every status change of the asset. Gaps are normal: internal
  steps (queued, deleting) change the version but send no event.
- `data` never holds a full asset snapshot, storage keys or URLs. For anything else, call
  `GET /internal/v1/assets/{assetId}`.
- `schemaVersion` changes only for an incompatible change to `data`. New fields can appear
  at any time: ignore fields you don't know.

| `eventType` | `data` |
|---|---|
| `asset.uploaded` | `status: "uploaded"`, `assetType` |
| `asset.processing.started` | `status: "processing"`, `assetType` |
| `asset.processing.completed` | `status: "ready"`, `assetType`, and the ready facts. Videos: `durationSeconds`, `width`, `height`, `profileVersion`, `renditions` (`name`, `width`, `height`, `averageBitrate`, `peakBitrate`), `hasAudio`, `hasPoster`, `hasThumbnailStrip`. Documents and files: `contentType` (the real type), `sizeBytes`. Images: `contentType`, `sizeBytes`, `width`, `height`, `variants` (`name`, `width`, `height`). Main keeps what it needs for delivery URLs (docs/delivery.md) |
| `asset.processing.failed` | `status: "failed"`, `assetType`, `errorCode`, `errorMessage` (a fixed sentence per code, safe to show or log) |
| `asset.expired` | `status: "expired"`, `assetType` |
| `asset.deleted` | `status: "deleted"`, `assetType` |

There is no progress event. For a progress bar, poll `GET /internal/v1/assets/{assetId}`.

## Applying an event

1. **Dedupe by `eventId`.** Keep processed ids for at least 30 days. A duplicate gets `2xx`.
2. **Apply it only if `assetVersion` is newer** than the version stored for the asset;
   otherwise acknowledge it (`2xx`) and do nothing. This is what makes the order irrelevant: a
   late `asset.processing.started` (v4) never overwrites a `ready` (v6).
3. **Return `2xx` only after the event is safely recorded** (committed), so a crash before
   that gets it again.

## Your status code

| You answer | Streaming does |
|---|---|
| any `2xx` | delivered; done |
| `400`, `410`, `422` | **dead at once**, no retry. Use these only for events you will never accept |
| `429`, `503` | retry, waiting at least your `Retry-After` (seconds or an HTTP date) |
| `401`, `403`, `404` | retry, and alert after a run of them: it usually means a wrong URL or key |
| anything else, a timeout (10 s), a network error, a redirect | retry |

Retries wait 10 s, 30 s, 1 min, 5 min, 15 min, 30 min, then every hour, each varied by
±20 %, for up to 24 hours after the event was created. Then the event is **dead**: Streaming
alerts, and an operator can replay it.

A dead or retrying event never holds back other events, of the same asset or any other.

## Replay

An operator can send events again after fixing a problem:

```http
POST /internal/v1/admin/events/replay
Authorization: Bearer <token with scope streaming:admin>

{ "assetId": "ast_…" }                                   // or
{ "from": "2026-12-01T00:00:00Z", "to": "2026-12-02T00:00:00Z", "eventType": "asset.processing.completed", "status": "any", "dryRun": true }
```

- Filters: an `assetId`, or a time range (`from` inclusive, `to` exclusive, on `occurredAt`),
  optionally an `eventType`. `status`: `dead` (default), `sent`, or `any` (both).
- `dryRun: true` only counts. A call may reset at most 10,000 events (`REPLAY_TOO_LARGE`
  otherwise).
- Replayed events keep their **`eventId`**, with a fresh 24-hour retry budget. If you already
  have one, your dedupe acknowledges it. To make Main re-apply a sent event, drop its dedupe
  record first.

## Keys and rotation

- A secret is at least 32 random bytes (`openssl rand -base64 32`), kept in an environment
  variable or a secret manager on both sides, never in git.
- Streaming signs with **one** current key (`WEBHOOK_SIGNING_KEY_ID`,
  `WEBHOOK_SIGNING_SECRET`). Main accepts a **set**: the current key and, during a rotation,
  the previous one.
- Rotation, without losing an event:
  1. Main adds the new key id and secret to its accepted set.
  2. Streaming switches to the new key (redeploy with the new id and secret).
  3. After 24 hours, Main removes the old key. Every attempt is signed when it is sent, so
     nothing signed with the old key is still in flight by then; the day covers a slow rollout,
     or a rollback of Streaming to the old key.

## Configuration (Streaming)

| Variable | Default | |
|---|---|---|
| `WEBHOOK_URL` | unset | Main's endpoint, https in production. Unset: nothing is sent; events wait in the outbox |
| `WEBHOOK_SIGNING_KEY_ID`, `WEBHOOK_SIGNING_SECRET` | | required with `WEBHOOK_URL` |
| `WEBHOOK_REQUEST_TIMEOUT` | `10s` | |
| `WEBHOOK_RETRY_SCHEDULE`, `_JITTER`, `_WINDOW` | `10s,30s,1m,5m,15m,30m,1h`, `0.2`, `24h` | |
| `WEBHOOK_BATCH_SIZE`, `_CONCURRENCY`, `_LEASE` | `50`, `10`, `60s` | dispatcher claims and sends |
| `WEBHOOK_POLL_BUSY_INTERVAL`, `_IDLE_MIN`, `_IDLE_MAX` | `1s`, `2s`, `5s` | |
| `WEBHOOK_MISCONFIGURED_ALERT_AFTER` | `5` | 401/403/404 in a row before the alert |
| `WEBHOOK_REPLAY_MAX_EVENTS` | `10000` | |
| `WEBHOOK_DISPATCHER_ENABLED` | `true` | per-worker switch |
| `OUTBOX_SENT_RETENTION`, `OUTBOX_DEAD_RETENTION` | `30d`, `90d` | purge comes with Task 14 |

The dispatcher runs in every worker process; claims never overlap, so more workers just
share the load. Alerts are `error` log lines starting with `ALERT webhook`.
