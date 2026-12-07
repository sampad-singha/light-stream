# Object events (backup trigger)

Storage "object created" events are a **backup** for confirming uploads. Main's complete call
is the primary trigger (ADR 016), so the service is correct with events turned off. Decisions:
[ADR 017](adr/017-object-events-backup-trigger.md).

| Environment | `OBJECT_EVENTS_SOURCE` |
|---|---|
| Local dev, CI | `none` (default). The consumer doesn't start. |
| Staging, production on R2 | `cloudflare-queue` |

The consumer runs **only in the worker** (`npm run start:worker:dev`).

## Cloudflare setup (per environment)

This is infrastructure config, not app code. Replace the names; the examples use the
`wrangler` CLI (`npx wrangler login` first).

1. **Queues**: the event queue and its dead-letter queue (DLQ).

   ```bash
   npx wrangler queues create streaming-object-events
   npx wrangler queues create streaming-object-events-dlq
   ```

2. **Message retention** on the event queue. Cloudflare's default is 4 days, the maximum 14:

   ```bash
   npx wrangler queues update streaming-object-events --message-retention-period-secs 345600
   ```

   Then set `CLOUDFLARE_QUEUE_MESSAGE_RETENTION_SECONDS` to the same value. **Inbox retention
   (`INBOX_RETENTION_DAYS`, 7) must be longer than the queue's retention.** The worker refuses
   to start otherwise.

3. **HTTP pull consumer** with retries and the DLQ:

   ```bash
   npx wrangler queues consumer http add streaming-object-events \
     --batch-size 10 --message-retries 5 \
     --dead-letter-queue streaming-object-events-dlq \
     --visibility-timeout-secs 60
   ```

   - The app sends its own `batch_size` and `visibility_timeout_ms` with every pull
     (`OBJECT_EVENTS_BATCH_SIZE`, `OBJECT_EVENTS_VISIBILITY_TIMEOUT_SECONDS`). Keep them in line
     with these flags.
   - A message that fails 5 times goes to the DLQ. **Nothing consumes the DLQ**:
     - Its backlog is a metric with an alert: set `CLOUDFLARE_DLQ_QUEUE_ID` (the token needs
       Queues read) and the worker exports `streaming_object_events_dlq_messages`
       (docs/observability.md).
     - The Task 14 reconciler confirms any single-PUT upload whose event ended up there.
   - Cloudflare's pull-consumer page doesn't mention the DLQ, while the consumer API and
     `wrangler` support it. Confirm once per account that a message failing 5 times appears in
     the DLQ.

4. **Event notification rule** on the **originals** bucket: object-create, prefix `originals/`
   **only**. Worker writes under `outputs/` must not raise events. Rules can't overlap, so
   don't add an unfiltered object-create rule on the same bucket.

   ```bash
   npx wrangler r2 bucket notification create <originals-bucket> \
     --event-types object-create --prefix "originals/" \
     --queue streaming-object-events
   ```

5. **API token** for the worker: Account → **Queues → Edit** (that is, `queues_read` and
   `queues_write`). Pulling and acknowledging both change queue state. The worker reads and
   writes objects with its **R2 S3 credentials** (`STORAGE_*`), not with this token.

## Worker configuration

| Variable | Default | Meaning |
|---|---|---|
| `OBJECT_EVENTS_SOURCE` | `none` | `none` or `cloudflare-queue` |
| `OBJECT_EVENTS_CONSUMER_ENABLED` | `true` | On/off switch for the consumer |
| `OBJECT_EVENTS_BATCH_SIZE` | `10` | Messages per pull (1–100) |
| `OBJECT_EVENTS_VISIBILITY_TIMEOUT_SECONDS` | `60` | Lease per pulled message; an unacknowledged message comes back after it |
| `OBJECT_EVENTS_POLL_INTERVAL_MS` | `5000` | Wait after an empty or partial batch, or a failed poll; a full batch re-polls at once |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_QUEUE_ID`, `CLOUDFLARE_API_TOKEN` | none | Required for `cloudflare-queue`. The queue **id** (not its name) is listed by `npx wrangler queues list` and in the dashboard. |
| `CLOUDFLARE_QUEUE_MESSAGE_RETENTION_SECONDS` | `345600` | Mirror of the queue's retention, for the inbox rule |
| `INBOX_RETENTION_DAYS` | `7` | Dedupe retention; must exceed the queue's retention |

## What happens to each message

- **Acknowledged after the database commit:**
  - an upload confirmed by its event
  - an upload already confirmed by the complete call (a normal duplicate)
  - a redelivered message (inbox duplicate)
- **Acknowledged and logged:**
  - a key no upload owns (warn)
  - an event that isn't object-create (warn)
  - an upload that can't be confirmed for good, e.g. an expired session or a size mismatch
    (warn)
  - a malformed message (error)
- **Not acknowledged:** a transient failure, such as the database or storage being
  unavailable. Cloudflare delivers it again after the visibility timeout, up to 5 times, then
  moves it to the DLQ.

## Live test against Cloudflare (opt-in)

`npm run test:r2-events` uploads one small file to R2 with no complete call, then pulls from
the queue until the event confirms the upload. It also checks that a real R2 message reads as
the adapter expects. It's **skipped** unless these are set, in the environment or `.env`:

```
E2E_R2_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
E2E_R2_ACCESS_KEY_ID=...
E2E_R2_SECRET_ACCESS_KEY=...
E2E_R2_BUCKET=<dev bucket with the originals/ notification rule>
E2E_CLOUDFLARE_ACCOUNT_ID=...
E2E_CLOUDFLARE_QUEUE_ID=...
E2E_CLOUDFLARE_API_TOKEN=...
```

- **Database:** it uses the `_test` database. It writes one object under `originals/` and
  deletes it afterwards.
- **Use a dedicated dev queue:** the test handles every message it pulls, the way the worker
  would.
