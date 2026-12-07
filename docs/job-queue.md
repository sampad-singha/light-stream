# Job queue (operations)

Background processing runs on BullMQ + Redis. Decisions:
[ADR 018](adr/018-job-queue.md). The database is the source of truth: Redis holds only "run
job X", and losing it loses no work, though Task 14's reconciler is needed to re-enqueue.

## Redis settings (per environment)

These are infrastructure config, not app code. Both are required in staging and production.

| Setting | Value | Why |
|---|---|---|
| `maxmemory-policy` | `noeviction` | BullMQ requires it. Any evicting policy lets Redis delete queued jobs under memory pressure. |
| `appendonly` | `yes` | The queue survives a Redis restart. |
| `appendfsync` | `everysec` | At most about a second of queue writes is lost in a crash. The reconciler repairs that from the database. |

- **Self-hosted Redis:** `redis-server --appendonly yes --appendfsync everysec --maxmemory-policy noeviction`,
  or the same three lines in `redis.conf`. Local Docker Compose runs exactly this.
- **Managed Redis:** set `maxmemory-policy` to `noeviction` in the provider's parameter
  settings (AWS ElastiCache: a custom parameter group). Turn persistence on where the provider
  offers it (ElastiCache: AOF isn't available on recent engine versions; use snapshots plus a
  replica, and rely on the reconciler).
- **Startup check:** the api and the worker log a warning when `maxmemory-policy` isn't
  `noeviction`:

  ```
  Redis maxmemory-policy is "allkeys-lru". The job queue needs "noeviction": under memory pressure Redis would delete queued jobs
  ```

  BullMQ prints its own `IMPORTANT! Eviction policy is …` line too. Treat either as a
  deployment error.
- **Size Redis with headroom:** with `noeviction`, a full Redis refuses writes, so enqueues
  fail and the callers retry. Finished jobs are pruned after `JOB_KEEP_COMPLETED` (1 day) and
  `JOB_KEEP_FAILED` (14 days).

## Configuration

Durations take a unit: `ms`, `s`, `m`, `h`, `d`.

| Variable | Default | Meaning |
|---|---|---|
| `JOB_QUEUE_PREFIX` | `streaming` | Redis key prefix of every queue |
| `JOB_ENQUEUE_TIMEOUT` | `5s` | Longest an enqueue waits for Redis before its caller fails and retries |
| `JOB_CONSUMERS_ENABLED` | `true` | Worker only: on/off switch for the consumers |
| `JOB_<QUEUE>_ATTEMPTS` | video 3, document 5, image 5, maintenance 3 | Attempts per job, the first included. Fixed when a job is added. |
| `JOB_<QUEUE>_TIMEOUT` | video `2h`, document `10m`, image `10m`, maintenance `15m` | Hard limit per attempt: the work is aborted, child processes killed |
| `JOB_<QUEUE>_CONCURRENCY` | video 1, document 4, image 4, maintenance 1 | Jobs one worker process runs at once. Scale video by adding workers. |
| `JOB_BACKOFF_BASE` / `JOB_BACKOFF_MAX` | `30s` / `30m` | Retry delay: base, doubling, capped |
| `JOB_BACKOFF_JITTER` | `0.2` | Each delay varies by up to ±20 %, never above the max |
| `JOB_KEEP_COMPLETED` / `JOB_KEEP_FAILED` | `1d` / `14d` | How long finished jobs stay in Redis for inspection |
| `JOB_LOCK_DURATION` | `30s` | How long a dead worker's job waits before another worker can take it over |
| `JOB_STALLED_CHECK_INTERVAL` | `30s` | How often workers look for such jobs |
| `JOB_MAX_STALLED_COUNT` | `1` | Take-overs allowed; one more fails the job with `PROCESSING_INTERRUPTED` |
| `JOB_ABORT_GRACE` | `30s` | After a timeout, how long the work has to stop before it is given up on |
| `JOB_SHUTDOWN_GRACE` | `20s` | On shutdown, how long running jobs may finish before they are handed back to the queue |

**Orchestrator grace period:** set it above `JOB_SHUTDOWN_GRACE + JOB_ABORT_GRACE` (50 s by
default). Kubernetes' default `terminationGracePeriodSeconds` of 30 s is too short.

## What happens to a job

- **Retried with backoff** after a failed attempt. The `ProcessingJob` row is `queued` again
  with that attempt's `errorCode`.
- **Failed for good** after the last attempt. The job and the asset are `failed`, with the
  `errorCode`, and an outbox event tells Main. The BullMQ job stays in the failed set for
  14 days.
- **Timed out:** the attempt is aborted, its child processes are killed, and it fails with
  `PROCESSING_TIMEOUT` (retried if attempts remain).
- **Its worker died:** once the lock expires, another worker runs the same attempt again.
  After more than `JOB_MAX_STALLED_COUNT` such interruptions it fails with
  `PROCESSING_INTERRUPTED`.
- **The worker shuts down:** running jobs finish within the grace, or go back to the queue
  without using an attempt.

## Inspecting jobs

Queue keys are `<prefix>:<queue>:…`; job ids are `ProcessingJob` ids. With `redis-cli`:

```bash
redis-cli ZRANGE streaming:document:failed 0 -1     # failed job ids, oldest first
redis-cli HGETALL streaming:document:job_01J…       # one job: data, attemptsMade, failedReason, stacktrace
redis-cli LLEN streaming:document:wait              # waiting jobs
```

The database has the full history: `processing_jobs` (status, attempts, errorCode, timestamps)
and the asset's outbox events: `GET /internal/v1/admin/assets/{id}/history` shows them, and
`GET /internal/v1/admin/queues` the queues. Queue metrics and alerts: docs/observability.md.

## The maintenance queue

Consumed by every worker (one job at a time, `JOB_MAINTENANCE_*`). Job types so far
([ADR 024](adr/024-references-deletion-and-lifecycle.md)):

| Type | Job id | What |
|---|---|---|
| `asset.delete` | `delete-{assetId}` | Deletes an asset in `deleting`: waits for its running processing (deferred, no attempt used, up to `ASSET_DELETE_WAIT_FOR_JOBS`), blocks it at the edge, deletes its objects, then its rows, and writes `asset.deleted`. Enqueued by `DELETE /assets/{id}` and by GC. |

A delete job that fails for good logs `ALERT maintenance job … failed for good`; the asset stays
`deleting`, and the lost-work reconciler enqueues its job again after 15 min (ADR 025).

Scheduled maintenance (GC, sweeps, purges, the reconcilers) doesn't use the queue: each
worker's scheduler runs it under a PostgreSQL lease (docs/maintenance.md).
