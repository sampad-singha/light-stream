# 024 — References, deletion, garbage collection and storage lifecycle

- Status: accepted
- Date: 2026-12-05
- Task: 13 (plan Task 13, README §5.6, §6, §7.1, §11)
- Builds on: ADR 008 (transactions, outbox), ADR 018 (job queue, AbortSignal), ADR 022
  (outbox delivery), ADR 023 (the edge deny list)
- Changes: ADR 012 (originals under their type), ADR 022 (outbox rows no longer cascade from the
  asset), the `attached` flag (replaced by references)
- Operations: [docs/storage-lifecycle.md](../storage-lifecycle.md)

## Context

Nothing may be deleted while Main uses it, and nothing may be kept forever by accident. Until
now `attach`, `detach` and `DELETE` answered 501, an asset had a never-set `attached` flag,
and deleting a processing asset wasn't possible.

## 1. References

- **`asset_references (asset_id, ref_type, ref_id)`**, all three the primary key.
  `refType`/`refId` are Main's record type and id, e.g. (`section_video`, `812`); the id is
  stored as text (Main may send a number or a string).
- `POST /assets/{id}/attach` and `/detach` with `{ refType, refId }` are **idempotent per
  record**. **Attached = at least one reference**; the asset view shows `attached` and
  `referenceCount`. The `attached` column is gone (the migration kept a `legacy` reference for
  any asset that had it set; none should have).
- **attach** is allowed in every state but `deleting` and `deleted` (409 `ASSET_DELETED`).
  **detach** is allowed in any state; removing a reference records `lastDetachedAt`.
- Both are naturally idempotent by their key, so they take no `Idempotency-Key`.

## 2. Garbage collection

A maintenance job (amended by ADR 025: run hourly by the scheduler, not through the queue):

- **Candidates:** unattached `ready` or `failed` assets whose `max(statusChangedAt,
  lastDetachedAt)` is older than **7 days** (`ASSET_GC_MIN_AGE`), and unattached `expired`
  assets at once. `statusChangedAt` is a new column set on every status change: it is
  `readyAt` / `failedAt` for these assets.
- **The attach race:** each candidate is checked again in the transaction that moves it to
  `deleting`, after locking its row (`SELECT … FOR UPDATE`). Attach takes the same lock. So
  an attach that got there first wins and the asset stays; one that comes after sees
  `deleting` and gets 409. Never a deleted asset with a reference.
- **Dry run** (`ASSET_GC_DRY_RUN`): logs the candidates and changes nothing. **On by default,
  for the first production week**; then set it to `false`.
- **At most 500 per run** (`ASSET_GC_MAX_PER_RUN`), oldest first.
- ~~Each run also enqueues the delete job again for assets left in `deleting`.~~ The lost-work
  reconciler does that since Task 14 (ADR 025).
- Scheduled hourly since Task 14 (ADR 025).

## 3. Deleting while processing: cancel, then delete

- **State machine:** `pending_upload`, `uploaded`, `queued`, `processing`, `ready`, `failed`
  → `deleting`; nothing leaves `deleting` but `deleted`; `deleted` is final. We also allow
  `expired → deleting`, so GC's "tombstone expired assets at once" uses the same path as every
  other deletion (an expired asset only has leftovers, if anything).
- **Running work stops by itself:**
  - the pipeline runner checks the status before each step and in each step's commit
  - while a step or a video task runs, a watcher reads the asset's status every
    `PROCESSING_CANCEL_CHECK_INTERVAL` (10 s); at `deleting` it aborts the job's signal, which
    kills FFmpeg and stops uploads
  - the job fails with `ASSET_DELETED`, **permanently** (no retry), and its failure is recorded
    without touching the asset
  - a queued job or task that starts later sees `deleting` and stops at once
- **The delete job waits** while any of the asset's processing jobs or video tasks is
  `running` in the database, re-checking every 15 s without using an attempt
  (`ASSET_DELETE_RECHECK`), up to **15 min** (`ASSET_DELETE_WAIT_FOR_JOBS`), then proceeds
  anyway (logged). So a late upload from a dying job can't recreate objects after cleanup.
- **`pending_upload`:** the delete request aborts the upload session at once (no part can be
  completed any more) and the job aborts the multipart upload in storage.

## 4. Deletion order

`DELETE /assets/{id}` (or GC) moves the asset to `deleting` and enqueues the delete job
(`asset.delete`, job id `delete-{assetId}`), which:

1. adds the asset to the **edge deny list** (ADR 023), so every edge refuses it within about a
   minute, cached copies included
2. **deletes every object** under its prefixes, in batches: `originals/{type}/{id}/`,
   `outputs/{id}/`, and an original left at the pre-Task-13 key; aborts its multipart uploads
3. **in one transaction:** deletes its outputs, processing jobs (with their tasks) and
   references; the asset becomes `deleted`; `asset.deleted` goes to the outbox

- **Outbox rows don't cascade from the asset row any more** (the foreign key is dropped): the
  event, and every earlier one, outlives the asset.
- **The asset row stays as a tombstone for 90 days** (`ASSET_TOMBSTONE_RETENTION`, at least
  the dead-event retention, checked at startup). Meanwhile `GET` answers `deleted` and `DELETE`
  again answers the same 202. Then the tombstone is purged and `GET` answers 404 (the purge
  job is Task 14). The upload session stays with the tombstone.
- Every step is idempotent: a retried or duplicate job does the same again, and finds the asset
  `deleted` at the end.
- A delete job that fails for good logs `ALERT`; the asset stays `deleting` and the lost-work
  reconciler (ADR 025) enqueues its job again.

## 5. `force`

- Deleting an attached asset needs `force=true` **and** the `streaming:admin` scope. Without
  force: 409 `ASSET_ATTACHED` (`details.referenceCount`). With force but no admin scope: 403
  `INSUFFICIENT_SCOPE`. A forced deletion removes the references with the rest.

## 6. Storage layout and lifecycle

- **Originals move under their type:** `originals/{assetType}/{assetId}/source`
  (`ObjectKeys.original(type, id)`), so a lifecycle rule can target video originals by prefix.
  The object-event filter on `originals/` (ADR 017) still matches.
- **The upload session's `objectKey` is where the original is read from**, not a key derived
  again from the asset: originals uploaded before keep working at
  `originals/{assetId}/source`. `npm run storage:relocate` moves them (settled assets only;
  busy ones on a later run), together with Task 12's delivered files.
- **Lifecycle rules are provider configuration, not app code** (docs/storage-lifecycle.md):
  - abort incomplete multipart uploads after 3 days (both buckets)
  - `originals/video/` only: infrequent-access storage after 30 days (R2 Infrequent Access if
    the plan has it; S3 Standard-IA). Other originals stay in standard storage.
- **Re-encoding from infrequent-access storage incurs retrieval fees** (and objects there are
  billed for at least 30 days): a new encoding profile or an admin retry of an old video reads
  its whole original.

## Consequences

- Main must attach every record that uses an asset and detach when it stops; an asset nobody
  attaches is collected 7 days after it settles.
- Main sees `asset.deleted` for every deletion (requested, forced or collected).
- GC deletes nothing in production until the dry run is switched off after the first week.
- GC and the tombstone purge run only once Task 14 schedules them; deletions requested through
  the API run now.
