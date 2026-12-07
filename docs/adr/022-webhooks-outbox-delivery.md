# 022 — Webhooks to Main: outbox delivery, signing, retries, replay and scopes

- Status: accepted; amended by ADR 024 (Task 13): outbox rows no longer have a foreign key to
  the asset, so events (`asset.deleted` included) outlive it
- Date: 2026-12-05
- Task: 11 (plan Task 11, README §7.2)
- Builds on: ADR 008 (transactional outbox), ADR 009 (outbox event types), ADR 014 (service
  tokens), ADR 018 (job queue, AbortSignal)
- Changes: ADR 009 (only six event types are published; the stored payload is the webhook's
  `data`), ADR 018 (no `webhooks` queue), the plan's "ordered per asset, one in flight per
  asset" and "coarse progress milestones"
- Guide for Main: [docs/webhooks.md](../webhooks.md)

## Context

Since Task 2 every asset status change writes an outbox row in the same transaction. Nothing
sent them yet. Task 11 delivers them to Main: signed, retried, never lost, and replayable by
an operator. It also adds an admin scope, since the replay is the first route Main's normal
traffic must not call.

## 1. Endpoint, signature, secrets

- **One webhook URL per environment** (`WEBHOOK_URL`) for every event type. Unset, nothing is
  sent: events wait in the outbox (local dev, CI). Production uses https.
- **Headers:** `X-Streaming-Signature: v1=<hex HMAC-SHA256 of "${timestamp}.${rawBody}">`,
  `X-Streaming-Timestamp` (unix seconds), `X-Streaming-Key-Id`, `X-Streaming-Event-Id`,
  `X-Streaming-Event-Type`, `X-Correlation-Id`.
  - `v1=` names the scheme, so a later one can be added without breaking Main.
  - The HMAC key is the secret's UTF-8 bytes, as most webhook senders do it.
- **Every attempt is re-signed** with a fresh timestamp; the `eventId` and body stay the same.
  So Main's 5-minute drift check never rejects a legitimate retry.
- **Secrets:** at least 32 random bytes (the config refuses fewer than 43 base64 characters),
  from the environment or a secret manager, never in git. Streaming signs with **one** current
  key; Main accepts a **set** (current + previous).
  - Rotation: Main adds the new key → Streaming switches to it → Main removes the old one
    after 24 h.
- `X-Correlation-Id` is the correlation id of the request that caused the change (stored on
  the outbox row), or the event id when a worker step caused it.
- **Requests:** 10 s timeout (connection included), redirects never followed (a redirect is a
  failure, retried), the response body never read.

## 2. Responses

| Answer | Result |
|---|---|
| any 2xx | delivered (`sent`) |
| 400, 410, 422 | `dead` at once: Main will never accept the event |
| 429, 503 | retried, no sooner than `Retry-After` (seconds or HTTP date) |
| 401, 403, 404 | retried, and an alert after a run of them (`WEBHOOK_MISCONFIGURED_ALERT_AFTER`, 5): likely a wrong URL or key |
| anything else, timeouts, network errors | retried |

401/403/404 are retried rather than dead: they usually come from our configuration, not the
event, and a fix should deliver everything held back.

## 3. No per-asset ordering

The plan said "ordered per asset, one in flight per asset". We dropped it:

- Events go out in creation order, best effort, with no per-asset blocking.
- Correctness comes from Main ignoring an event whose `assetVersion` isn't newer than the
  one it stored, which it has to do anyway (retries, replays and at-least-once delivery
  reorder events whatever we do).
- A dead event never blocks later events. Strict ordering would have stalled an asset behind
  one bad event until an operator replayed it.

`assetVersion` has gaps: internal statuses (`queued`, `deleting`) still increment the version,
but write no event.

## 4. Payload and event types

- **Envelope:** `eventId`, `eventType`, `schemaVersion` (1), `occurredAt`, `assetId`,
  `assetVersion`, `data`.
- **`data`:** `status` and `assetType`, plus `errorCode` and `errorMessage` on
  `asset.processing.failed`, and the ready facts (ADR 021) on `asset.processing.completed`.
  - No asset snapshot, no storage keys or URLs. Main calls `GET /assets/{id}` for more.
  - `errorMessage` is a fixed sentence per `errorCode` (`failure-messages.ts`), never an
    exception message, which could name paths or hosts.
- **The outbox row stores exactly that `data`** (`payload`), so what is sent is what was
  written in the transaction. The migration reshaped existing rows (`from` dropped, ready
  facts moved to the top level).
- **Six published types:** `asset.uploaded`, `asset.processing.started`,
  `asset.processing.completed`, `asset.processing.failed`, `asset.expired`, `asset.deleted`.
  - `asset.queued` and `asset.deleting` are internal steps: no outbox row any more (the
    migration deleted the existing ones).
  - **No `asset.processing.progress`.** A progress bar polls `GET /assets/{id}`; progress
    events would be most of the traffic, for state Main can read when it needs it.

## 5. The outbox, not a queue

The worker's dispatcher polls the outbox table directly. The `webhooks` BullMQ queue planned
in Task 7 was never created and is dropped: a second copy of each event would have to be kept
consistent with the table, and the table already has everything a queue gives (due time,
attempts, a claim).

Columns added: `correlation_id`, `delivery_started_at` (start of the retry window),
`leased_until`/`lease_owner` (the claim), `sent_at` (was `published_at`), `dead_at`,
`last_status_code`. The status `published` became `sent`. Indexes: `(status,
next_attempt_at)` for the claim, `(occurred_at)` for replay by time range.

## 6. Dispatcher

- **A polling loop in every worker** (`OutboxDispatcher`), started at bootstrap unless
  `WEBHOOK_DISPATCHER_ENABLED=false` or no URL is set.
- **Claim in a short transaction, then send.** One statement claims up to 50 due events
  (`FOR UPDATE SKIP LOCKED`, oldest first) and sets `leased_until = now() + 60 s` and the
  instance's `lease_owner`; it commits before any request. No transaction is ever open during
  an HTTP call.
  - Lease times use the database's clock, the one every instance shares.
  - Concurrent dispatchers claim disjoint batches; an expired lease makes the row claimable
    again (crash recovery).
- **Send with concurrency 10**, recording each result as it comes (`sent`, a new
  `next_attempt_at`, or `dead`), each write conditional on still owning the lease.
- **A request starts only while it fits in the lease** (timeout × 1.25 left). Otherwise the
  event is released unsent. So no other instance can claim an event while it is being sent;
  only a result write delayed past the lease can cause a second send, which Main dedupes.
- **Polling:** every 1 s after a round that found work; 2 s growing to 5 s while idle.
- **Retries:** 10 s, 30 s, 1 min, 5 min, 15 min, 30 min, then hourly (the last delay
  repeats), each ±20 % jitter, never shorter than `Retry-After`. No attempt starts more than
  24 h after `delivery_started_at`: the event is `dead` instead.
- **Shutdown** (`onModuleDestroy`, before Prisma disconnects): requests in flight are aborted;
  events that got no answer are released without counting an attempt.
- **Alerts** are `error` logs starting `ALERT webhook`: each dead event, and a run of
  401/403/404. Each also has a metric and an alert rule (ADR 026), and every webhook carries
  the W3C `traceparent` of the change that wrote it.

## 7. Replay and scopes

- `POST /internal/v1/admin/events/replay`:
  - filters: `assetId` and/or a time range (`from` inclusive, `to` exclusive, on
    `occurred_at`; both or neither), optional `eventType`, `status` `dead` (default), `sent`
    or `any`. Pending events are never touched, so a replay can't disturb a send in flight.
  - `dryRun` returns the count only.
  - At most 10,000 events per call (`WEBHOOK_REPLAY_MAX_EVENTS`): more → 422
    `REPLAY_TOO_LARGE`. The update itself is limited too, so a race can't exceed it.
  - Matching events go back to `pending`, due now, with a fresh retry window and
    `attempts = 0`, keeping the **same `eventId`**. The call is logged with the caller.
- **Scopes** on the existing service token (ADR 014), in its `scope` claim (space-separated):
  - every route needs `streaming:internal`
  - every `/admin` route, and routes marked `@RequireScope(SERVICE_SCOPES.admin)` (the
    planned `POST /assets/{id}/retry`), need `streaming:admin` instead
  - a token without it: 403 `INSUFFICIENT_SCOPE` with `WWW-Authenticate: Bearer
    error="insufficient_scope", scope="…"` (RFC 6750). Authentication runs first, so a bad
    token is still 401.
  - Main mints admin-scoped tokens only from its admin backend paths.
- **Why a custom guard, not `@nestjs/authorization`:** the rule is one claim per route, and
  the package's policies would need a declaration on every route plus a dependency, for no
  gain. `ServiceScopeGuard` runs as a second global guard; its module is imported after
  `AuthenticationModule`, because Nest runs global guards in module scan order.

## 8. Retention

Sent events are kept 30 days, dead ones 90 (`OUTBOX_SENT_RETENTION`,
`OUTBOX_DEAD_RETENTION`). The purge job comes with the maintenance jobs (Task 14).

## Consequences

- Main must dedupe by `eventId` (keep ids at least 30 days), apply only newer
  `assetVersion`s, verify the signature over the raw body with a key set, and answer 2xx only
  after recording the event (docs/webhooks.md).
- Main's service tokens need a `scope` claim from now on: tokens without one get 403 on every
  route. This must ship in Main together with this release.
- Throughput is bounded by batch × concurrency per worker per round; more workers add
  capacity without coordination.
- ~~An outbox row is deleted with its asset (`ON DELETE CASCADE`).~~ Since Task 13 (ADR 024)
  outbox rows have no foreign key to the asset: they outlive it and are purged by their own
  retention.
