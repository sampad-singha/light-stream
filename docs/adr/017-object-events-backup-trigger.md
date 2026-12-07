# 017 — Object events: a backup trigger for uploads

- Status: accepted
- Date: 2026-12-01
- Task: 6 (README §7.3, plan Task 6)
- Builds on: ADR 016 (the complete call is the primary trigger)

## Context

Since ADR 016, Main's complete call confirms every upload. Storage "object created" events
are a **backup**. They cover:
- a single PUT whose complete call never came
- an upload whose storage completion succeeded but whose database commit didn't (both modes)

The system is correct with no event source at all.

## 1. Sources

`ObjectEventSource` is a port (`src/common/object-events/`) with two operations:
- `receive(max)`: a batch of messages, each leased until it is acknowledged.
- `acknowledge(receipts)`.

Adapters are chosen by `OBJECT_EVENTS_SOURCE`:

| Value | Use |
|---|---|
| `none` (default) | Local dev and any environment without events. The consumer doesn't start. |
| `cloudflare-queue` | R2 event notifications, read through the Cloudflare Queues **HTTP pull** API. |
| in-memory fake | Tests only (`test/support/fake-object-event-source.ts`). |

**No MinIO notification adapter.** It would never run in production for a backup-only path.
An S3/SQS adapter can be added behind the same port.

**The Cloudflare adapter:**
- `POST …/queues/{id}/messages/pull` with `batch_size` and `visibility_timeout_ms`.
- `POST …/messages/ack` with `{ acks: [{ lease_id }] }`.
- Bodies: base64 for `json` and `bytes`, plain for `text`. Each body is validated as an R2
  notification: `action`, `bucket`, `object.key`, plus `size`, `eTag` and `eventTime` when
  present.
- `PutObject`, `CopyObject` and `CompleteMultipartUpload` count as `object-created`.
- Any HTTP or API failure is transient (`ObjectEventSourceError`).
- Message shapes follow the Cloudflare docs as read on 2026-12-01. The opt-in live test checks
  them against the real service.

## 2. Handling one message (`HandleObjectEvent`)

| Message | Action | Acknowledged |
|---|---|---|
| Malformed (not JSON, not an R2 event) | log **error** | yes |
| Not object-created (e.g. `DeleteObject`) | log warn | yes |
| Already processed (inbox) | duplicate, log debug | yes |
| Key matches no upload session | log **warn**, ignore | yes |
| Session already completed (by the complete call) | normal duplicate | yes |
| Session open | `ConfirmUpload` → `queued` | yes, **after the DB commit** |
| `ConfirmUpload` refuses with a domain error (expired, size mismatch…) | log warn | yes: retrying can't change a decision |
| Anything else (DB or storage unavailable) | log warn | **no**: redelivered after the visibility timeout |

- **Same use case for every trigger:** both upload modes go through the same idempotent
  `ConfirmUpload` as the complete call.
- **Multipart:** an event for a completed multipart object only ever follows our own
  CompleteMultipartUpload, so the event never *completes* an upload. Confirming from it covers a
  crash between storage completion and the DB commit.

## 3. Consumer (worker only)

`ObjectEventConsumer` lives in `AssetEventsModule`. `WorkerModule` imports it together with
`ObjectEventsModule`; `ApiModule` imports neither, and a test checks that.

- **Polling:** pull a batch of `OBJECT_EVENTS_BATCH_SIZE` (10). A full batch re-polls at once;
  otherwise wait `OBJECT_EVENTS_POLL_INTERVAL_MS` (5 s). A failed poll is logged and retried
  after the same wait.
- **Lease:** `OBJECT_EVENTS_VISIBILITY_TIMEOUT_SECONDS` (60 s).
- **Acks:** handled messages are acknowledged together after the batch, so every ack follows
  its commit. If the ack call itself fails, the messages come back, and the inbox recognises
  them.
- **On/off:** `OBJECT_EVENTS_CONSUMER_ENABLED`, independent of the source.
- **Shutdown:** the batch in hand finishes, then the loop stops. The wait is interrupted.

## 4. Queue configuration (Cloudflare side; see `docs/object-events.md`)

- **Notification rule:** `object-create` on the originals bucket, prefix **`originals/` only**,
  so worker writes to `outputs/` raise no events.
- **Consumer:** HTTP pull, `--message-retries 5`, and a **dead-letter queue**.
  - Nothing consumes the DLQ automatically. Its depth is a metric with an alert
    (`streaming_object_events_dlq_messages`, ADR 026).
  - The Task 14 reconciler covers anything that ends up there (missed single-PUT uploads).
  - The Cloudflare docs partly conflict on whether pull consumers use the DLQ; the live test
    setup confirms it.
- **API token:** Queues read and write.

## 5. Inbox dedupe and retention

- **When rows are written:** a message is recorded when first received, and marked processed
  once its outcome is committed. A processed message is a duplicate.
- **Crash safety:** a crash between the commit and the mark leaves it unprocessed. Its
  redelivery runs `ConfirmUpload` again, which returns the same result. Correctness never
  depends on the inbox; it saves the storage HEAD and logs each message.
- **Retention:** `INBOX_RETENTION_DAYS` (7). `PurgeExpiredInboxMessages` deletes by
  `received_at` in batches; Task 14 schedules it.
- **Rule: inbox retention MUST be longer than the queue's message retention** (Cloudflare
  default 4 days). Otherwise a message redelivered late would no longer be recognised.
  - The queue's setting is mirrored in `CLOUDFLARE_QUEUE_MESSAGE_RETENTION_SECONDS`.
  - With `OBJECT_EVENTS_SOURCE=cloudflare-queue`, the service **refuses to start** unless
    `INBOX_RETENTION_DAYS` × 1 day is longer than that value.

## Tests

- **(a) Fake source on the real worker** (PostgreSQL + MinIO):
  - confirm from an event alone
  - ack only after the commit
  - redelivered and duplicate events
  - unknown key, malformed message, non-create event
  - already-confirmed session, refused event
  - transient failure, then retry, then the DLQ after 5 attempts
  - a completed multipart object whose DB commit was lost
  - loop pacing and shutdown
  - api/worker separation
- **(b) The Cloudflare adapter against a local fake of the HTTP API:**
  - the requests it sends
  - R2 bodies: base64 JSON, text, delete events
  - malformed messages
  - ack, redelivery and attempts
  - HTTP, API, shape and network failures
  - missing credentials
- **(c) Opt-in, against real R2 and a real queue** (`npm run test:r2-events`): skipped unless the
  `E2E_*` credentials are set.

## Consequences

- **No events by default.** Local development and CI run with `none`. Uploads still complete
  through the complete call.
- **Operators own the Cloudflare setup:** the rule, the queue, the DLQ, the consumer and the
  token are infrastructure config, documented, not created by the app.
- **Keep two settings in sync:** `CLOUDFLARE_QUEUE_MESSAGE_RETENTION_SECONDS` must follow any
  change to the queue's retention.
