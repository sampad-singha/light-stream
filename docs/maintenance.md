# Maintenance and reconciliation (operations)

Every worker runs a scheduler with one timer per job. A cluster job runs on whichever worker
takes its lease (a row in `maintenance_leases`); the temp-disk sweep runs on every worker.
Decisions: [ADR 025](adr/025-maintenance-and-reconciliation.md).

## The jobs

| Job | Every | Config | Notes |
|---|---|---|---|
| `expire-upload-sessions` | 5 min | `MAINTENANCE_EXPIRE_SESSIONS_INTERVAL` | sessions past their TTL → `expired` |
| `confirm-missed-uploads` | 5 min | `MAINTENANCE_MISSED_UPLOADS_INTERVAL`, `MISSED_UPLOAD_MIN_AGE` (10 min), `MISSED_UPLOAD_MAX_PER_RUN` (200) | single-PUT only |
| `recover-lost-work` | 5 min | `MAINTENANCE_LOST_WORK_INTERVAL`, `LOST_*` | queued 5 min, processing 15 min (video 30), deleting 15 min; at most 3 recoveries |
| `check-stalled-outbox` | 5 min | `MAINTENANCE_OUTBOX_CHECK_INTERVAL`, `OUTBOX_STALLED_AFTER` (5 min) | alert only |
| `collect-unattached-assets` | 1 h | `MAINTENANCE_GC_INTERVAL`, `ASSET_GC_*` | **dry run by default** |
| `sweep-temp-disk` | 1 h | `MAINTENANCE_TEMP_DISK_INTERVAL` | on every worker |
| `sweep-orphan-objects` | 1 day | `MAINTENANCE_ORPHANS_INTERVAL`, `ORPHAN_GRACE` (24 h), `ORPHAN_MAX_PER_RUN` (500) | **dry run by default** (`ORPHAN_DRY_RUN`) |
| `purge-idempotency-records`, `purge-inbox-messages`, `purge-outbox-events`, `purge-tombstones` | 1 day | `MAINTENANCE_PURGES_INTERVAL`, `PURGE_BATCH_SIZE` (5000) | retention in §6 of the ADR |

Every interval varies by ±10 % (`MAINTENANCE_JITTER`). `MAINTENANCE_ENABLED=false` stops a
worker's timers (it still runs deletion jobs from the queue).

## What ran, and when

```sql
SELECT name, owner, leased_until, last_started_at, last_finished_at, last_succeeded_at,
       last_result
FROM maintenance_leases ORDER BY name;
```

- `leased_until` set: running now, on `owner` (`host:pid:id`).
- `last_result`: the run's summary (`3 job(s) recovered, 0 asset(s) failed, …`), or
  `failed: …`.
- Each run also logs one line: `[MaintenanceScheduler] recover-lost-work: … (120 ms)`.
- The temp-disk sweep has no row (it runs on every worker); look for its log line.

## Alerts

Each line below also has a metric and an alert rule (docs/observability.md, ADR 026), and
a job that hasn't succeeded within 3 of its intervals raises StreamingMaintenanceJobOverdue.
`GET /internal/v1/admin/maintenance` shows the table below without SQL, and
`POST /internal/v1/admin/maintenance/{job}/run` runs a job now, through its lease.


| Line starts with | Means | Do |
|---|---|---|
| `ALERT maintenance job <name> failed` | a run threw | it runs again at its next interval; look at the error |
| `ALERT asset … PROCESSING_LOST` | its processing was lost 3 times | find why workers lose jobs; retry the asset (`POST /internal/v1/assets/{id}/retry`, admin) |
| `ALERT webhook delivery stalled` | due events nobody sends | check that a worker runs the dispatcher with `WEBHOOK_URL` |

## First production week

`ASSET_GC_DRY_RUN` and `ORPHAN_DRY_RUN` default to `true`: GC and the orphan sweep only log
what they would delete (`GC dry run: would delete asset …`, `Orphan sweep dry run: would
delete …`). Read those lines for a week, then set both to `false`.

## A crashed worker

Its leases expire after `MAINTENANCE_LEASE` (2 min); another worker takes each job at its next
timer tick. A job it was running starts again from the beginning: every job is safe to repeat.

## After losing Redis

Nothing to do by hand: the timers keep running (they don't use Redis), and within 5 minutes
`recover-lost-work` replaces every lost processing job and re-enqueues lost deletions. Videos
resume from their finished renditions.
