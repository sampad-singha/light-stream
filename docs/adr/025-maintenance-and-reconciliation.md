# 025 — Maintenance and reconciliation jobs

- Status: accepted
- Date: 2026-12-05
- Task: 14 (plan Task 14, README §12)
- Builds on: ADR 017 (inbox), ADR 018 (job queue: the database decides, Redis is a cache of
  "run X"), ADR 022 (outbox), ADR 024 (deletion, GC, tombstones)
- Changes: ADR 024 (GC runs from the scheduler; the lost-work reconciler, not GC, re-drives
  deletions), ADR 018 (a lost job is replaced by a new `ProcessingJob` that inherits its work)
- Operations: [docs/maintenance.md](../maintenance.md)

## Context

Every gap the event flow can leave needs a job that closes it: an upload nobody confirmed, a
queue job lost with Redis, a deletion whose job vanished, rows past their retention. They must
run on one instance at a time, keep running when Redis is lost, and be safe to run at any time.

## 1. Scheduling and the lock

- **No BullMQ repeatable jobs:** their schedule lives in Redis and disappears with a flush.
- **A timer per job in every worker** (`@nestjs/schedule`'s `SchedulerRegistry`), each next run
  after its interval ± 10 % jitter (`MAINTENANCE_JITTER`). Timers don't touch Redis.
- **A lease in PostgreSQL** (`LockPort`, adapter `PrismaLeaseLock`), table
  `maintenance_leases (name PK, owner, leased_until, last_started_at, last_finished_at,
  last_result)`:
  - **claim** with one conditional statement: the lease is free or expired, **and** the job last
    started at least 80 % of its interval ago (so N workers' timers still run it about once per
    interval, not N times)
  - **renew** every third of the lease (`MAINTENANCE_LEASE`, 2 min) while the run lasts; a lost
    renewal aborts the run
  - **release** with the run's summary in `last_result`
  - times are the database's, which every instance shares
  - not session advisory locks: with Prisma's pool, the unlock isn't guaranteed to run on the
    connection that locked
- **The winner runs the work directly**, not through a queue. A crashed runner's lease expires
  and another instance takes over at its next tick.
- **The temp-disk sweep is local:** every worker sweeps its own disk, without a lease.
- **Deletion jobs stay on the `maintenance` BullMQ queue** (ADR 024): they are per-asset work,
  not a schedule.
- `MAINTENANCE_ENABLED=false` turns the timers off (tests run jobs with `runOnce`).

## 2. The jobs

| Job | Interval | What |
|---|---|---|
| `expire-upload-sessions` | 5 min | the Task 5 sweep: open sessions past their TTL → `expired` |
| `confirm-missed-uploads` | 5 min | §4 |
| `recover-lost-work` | 5 min | §3 |
| `check-stalled-outbox` | 5 min | due webhook events no dispatcher claims for 5 min → `ALERT` (events waiting for their next retry aren't stalled) |
| `collect-unattached-assets` | 1 h | GC (ADR 024) |
| `sweep-temp-disk` | 1 h | workspaces of dead processes, and this process's own that no job has open (older than 1 h); every worker |
| `sweep-orphan-objects` | daily | §5 |
| `purge-idempotency-records`, `purge-inbox-messages`, `purge-outbox-events`, `purge-tombstones` | daily | §6 |

Every interval is config (`MAINTENANCE_*_INTERVAL`). Each run logs a one-line summary and
keeps it with its lease; a run that throws logs `ALERT` and runs again at its next interval.

## 3. Lost work

The reconciler decides from the database, asking Redis only whether a job is still **live**
there (waiting, delayed, active, or waiting for its children; `JobQueue.isLive`):

- **queued:** the asset has been `queued` for 5 min and its processing job has no live queue job
  (missing after a flush, or finished in Redis while the database says queued)
- **processing:** no progress (the job's or its video tasks' `updated_at`) for 15 min, 30 for
  video, **and** nothing live in the queue for it (its job, a video's finalize job, its
  unfinished renditions). We added the liveness check: a job BullMQ still holds is BullMQ's to
  recover (stalled check, timeout), and replacing it would run the asset twice. A video
  waiting hours for disk is delayed in the queue, so live, so left alone.
- **deleting:** `deleting` for 15 min with no live delete job → `JobQueue.requeue` (which
  removes a finished job with the same id first: a failed one is still held by Redis)

**Recovery:** in one transaction under the asset's row lock, the lost job fails with `JOB_LOST`
(its unfinished tasks too, so the delete job's wait doesn't count them), and a **new
`ProcessingJob`** replaces it (a failed queue id can't be re-added; ADR 018):

- it inherits the lost job's completed checkpoints and a video's finished renditions (the task
  rows, with their results, under the new job's ids), so the work resumes
- a video's fan-out step runs again, and enqueues only the renditions not yet done; with none
  left, the finalize job runs at once
- `processing_jobs.recovery_count` counts the chain. After **3** recoveries
  (`LOST_MAX_RECOVERIES`) the asset fails with **`PROCESSING_LOST`** instead (`ALERT`)

**Admin retry is implemented** (`POST /assets/{id}/retry`, `streaming:admin`; it answered 501):
a `failed` asset goes back to `queued` with a fresh job (recovery count 0) that starts from the
beginning; anything else is 409 `ASSET_NOT_FAILED`.

## 4. Missed single-PUT uploads

Open single-PUT sessions older than 10 min (Main's complete call goes first) and younger than
the session TTL (24 h), at most 200 per run: the object is HEADed, and when it's there
`ConfirmUpload` does what the complete call would (the same size checks). Multipart sessions
are never completed by this job: nobody called complete, so they expire.

## 5. Orphan objects

- Storage is listed **by asset folder** (`StoragePort.listFolders`, a delimiter listing) under
  `originals/{type}/`, `originals/` (pre-Task-13 folders) and `outputs/`, never object by object.
- A folder is **orphaned** when its asset has no row, or is `deleted` or `expired`, **and** its
  newest object is older than 24 h (`ORPHAN_GRACE`). Only a candidate folder's objects are
  listed, to find the newest.
- Both buckets. **Dry run** (`ORPHAN_DRY_RUN`, on by default like GC's) and a per-run cap
  (`ORPHAN_MAX_PER_RUN`, 500 folders).
- **Not yet:** old version folders (`outputs/{id}/v{n}/` below the current profile). Future
  work, once re-encoding to a new profile exists.

## 6. Purges

Daily, in batches of 5,000 rows (`PURGE_BATCH_SIZE`), no export:

| Rows | Kept |
|---|---|
| idempotency records | 24 h (`IDEMPOTENCY_RETENTION_HOURS`) |
| inbox messages | 7 days (`INBOX_RETENTION_DAYS`) |
| sent outbox events | 30 days (`OUTBOX_SENT_RETENTION`) |
| dead outbox events | 90 days (`OUTBOX_DEAD_RETENTION`) |
| tombstones (`deleted` assets) | 90 days (`ASSET_TOMBSTONE_RETENTION`); then `GET` answers 404 |

Pending outbox events are never purged.

## Consequences

- A Redis flush loses no work: within ~5 min (queued) or 15–30 min (processing) every asset
  continues, and its finished work isn't redone.
- Operators read each job's last run from `maintenance_leases` and its log line; `ALERT` lines
  have metrics and alert rules since Task 15 (ADR 026), which also adds run-now and
  `last_succeeded_at`.
- GC and the orphan sweep delete nothing until their dry runs are switched off.
