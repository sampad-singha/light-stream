# 018 — Job queue: BullMQ behind a port, retries, timeouts and dead workers

- Status: accepted; amended by ADR 025 (Task 14): the lost-job reconciler replaces a lost job with a
  new `ProcessingJob` that inherits its completed steps and finished renditions
- Date: 2026-12-01
- Task: 7 (plan Task 7, README §5.2 and §12)
- Builds on: ADR 008 (transactions and outbox), ADR 016 (`ConfirmUpload`)

## Context

`ConfirmUpload` leaves an asset `queued` with a `ProcessingJob` row. Something must run that
job, retry it when it fails, stop it when it hangs, and survive a worker that dies mid-job.
The database stays the source of truth (plan rule 2): the queue carries only "process job X".

## 1. Port and adapter

Three ports live in `src/common/jobs/job-queue.port.ts`:
- `JobQueue.enqueue({ queue, id, type, payload })`. Both runtimes use it.
- `JobWorkers.consume(queue, consumer)`. Only the worker calls it.
- `JobConsumer`, which the application implements:
  - `run(job)`: one attempt, with an `AbortSignal`.
  - `failed(job, { error, final })`
  - `released(job)`

The adapter is **BullMQ 6.7** on `REDIS_URL` (`src/lib/jobs/`, global `JobsModule`, imported
by both runtimes). It is chosen by code, not config: no other adapter exists yet. SQS or
pg-boss would implement the same three ports.

**Queues:** `video`, `document`, `image` and `maintenance`. Each pipeline maps to a queue
(`PIPELINE_QUEUES`); generic files run on `document`, since they only get validated.
Webhooks have no queue: the worker's dispatcher polls the outbox table, which is the only
copy of an undelivered event (amended by ADR 022, which dropped the planned `webhooks` queue).

## 2. Job ids

**The BullMQ job id is the `ProcessingJob` row id (`job_…`).** This replaces the plan's
`{assetId}:{pipeline}:{attempt-group}`.
- **A duplicate enqueue is a no-op.** BullMQ ignores an add whose id it still holds, in any
  state.
- **An admin retry creates a new `ProcessingJob` row** (the retry endpoint, stubbed since
  Task 4), so it gets a new job id and the old job keeps its attempt history. `succeeded` and `failed` jobs are final in the domain:
  `start()` refuses them.
- **The reconciler (Task 14) decides from the database, not from Redis.** A failed job stays
  in Redis under its id for `JOB_KEEP_FAILED` (14 days), so re-adding that id would be
  silently ignored. To run the work again, create a new job row.

## 3. Enqueue after commit

`ConfirmUpload` enqueues **directly after its transaction commits** (`EnqueueProcessing`). It
does not relay through the outbox; the outbox stays for events to Main.
- **Only a job that is `queued` in the database is enqueued.**
- **Every repeated confirmation re-ensures the enqueue.** A repeated complete call, or an
  object event, is a no-op once the job is in Redis.
- **If Redis is down,** the enqueue fails within `JOB_ENQUEUE_TIMEOUT` (5 s; BullMQ itself
  waits for a first connection forever), and so does the caller:
  - the complete call answers 500 to Main, which retries;
  - an object event stays unacknowledged and is redelivered.

  The retry finds the session completed and enqueues. The confirmation itself stays
  committed.
- **A crash between the commit and the enqueue** leaves the job `queued` with nothing in
  Redis. The Task 14 reconciler finds those ("queued with no live job").

## 4. Retry policy (config)

| Queue | Attempts | Timeout per attempt | Concurrency per worker process |
|---|---|---|---|
| video | 3 | 2 h | 1 (FFmpeg uses every core: scale by adding workers) |
| document | 5 | 10 min | 4 |
| image | 5 | 10 min | 4 |
| maintenance | 3 | 15 min | 1 |

- **Backoff:** the delay before retry *n* is `min(30 s × 2^(n-1), 30 min)`, then varied by
  ±20 % and capped at 30 min again (`JOB_BACKOFF_BASE`, `JOB_BACKOFF_MAX`,
  `JOB_BACKOFF_JITTER`).
- **Why a custom backoff:** BullMQ's built-in exponential backoff has no cap, and only jitters
  downwards. Ours is a custom strategy on the workers (`retryDelayMs`).
- **Attempts are fixed when a job is added.** Changing `JOB_*_ATTEMPTS` affects new jobs only.

## 5. Timeouts stop the work

BullMQ 6.7.10 has **no job timeout** (checked in its source: there is no job or worker
option). It does pass an `AbortSignal` to processors that take three parameters, and offers
`cancelJob`. So the timeout lives in our wrapper, `runAbortable`, which the adapter puts
around every attempt:
1. At the queue's timeout, the attempt's signal aborts with `JobTimeoutError`
   (`PROCESSING_TIMEOUT`).
2. **Handlers must honour the signal:** `spawn(..., { signal })` kills FFmpeg, and streams and
   requests take it too. Tests prove a child process is killed.
3. The wrapper waits up to `JOB_ABORT_GRACE` (30 s) for the work to stop. A handler that
   ignores the abort is given up on and logged at error, because it may still be running.

Note for Task 9: base the video timeout on the duration (e.g. `duration × 2 + 15 min`,
capped) once each rendition is its own job.

## 6. Dead workers

A running job holds a lock that its worker renews (`JOB_LOCK_DURATION`, 30 s). When a worker
dies, the lock expires. Any worker's stalled check (`JOB_STALLED_CHECK_INTERVAL`, 30 s) then
puts the job back in `wait`, and another worker runs it.
- **A take-over repeats the same attempt number.** BullMQ counts stalls separately. The
  `ProcessingJob` row counts every start, so its `attempts` includes interrupted runs.
- **`JOB_MAX_STALLED_COUNT` (1)** take-overs are allowed. One more fails the job for good with
  `PROCESSING_INTERRUPTED`, so a job that crashes its worker every time can't loop.
  - BullMQ would also fail such a job, but without running any code of ours and *before*
    the database knew.
  - So the adapter checks `stalledCounter` when an attempt starts, and fails the job itself,
    database first.
  - BullMQ's own limit sits one higher, as a backstop.

## 7. Recording failures, database first

The adapter calls `consumer.failed` **before** BullMQ records the failure. The database
learns first; if the process dies in between, BullMQ runs the job again, and the runner
skips a job the database already finished.

| Failure | `ProcessingJob` | Asset |
|---|---|---|
| Not the last attempt | back to `queued`, `errorCode` of the attempt | stays `processing` |
| Last attempt, or interrupted too often | `failed`, `errorCode` | `failed`, `errorCode`, outbox `asset.processing.failed` (via `processing` if it never got there) |

- **The errorCode** is the thrown `DomainError`'s code (Task 8's `UNSUPPORTED_FILE_TYPE`, or
  `PROCESSING_TIMEOUT`); anything else is `PROCESSING_FAILED`.
- **Kept for inspection:** BullMQ keeps failed jobs for `JOB_KEEP_FAILED` (14 days), and
  completed ones for `JOB_KEEP_COMPLETED` (1 day). Pruning happens when another job
  finishes, so it is best-effort.
- **The `failed` event is only a backstop.** It catches a final failure the adapter didn't
  report: BullMQ failed the job without running it, or the database write failed. Recording
  is idempotent.

## 8. Running a job

`RunProcessingJob`:
1. **Start, in one transaction:** the job becomes `running` (attempt counted), and on its
   first attempt the asset moves `queued → processing`, with its outbox event.
2. **Work:** the pipeline handler for the job's pipeline runs.
3. **Finish:** the job becomes `succeeded`.

- **The handler, not the runner, moves the asset to `ready`.** It writes its outputs and
  metadata in that same transaction (Task 8).
- **Skipped:**
  - a job the database already finished, or no longer has
  - a job whose asset is no longer `queued`/`processing`: the job fails with
    `ASSET_NOT_PROCESSABLE`, and the asset is left as is
- **No pipeline handlers exist until Task 8.**
  - A queue is consumed only once every pipeline routed to it has a handler. Until then,
    real jobs wait in Redis.
  - Production registers no fake handlers. Tests register their own.

## 9. Shutdown

The consumer stops in `onModuleDestroy`. Nest runs that before the global modules' hooks, so
Prisma is still connected while jobs finish. (The Task 6 object-event consumer moved there
too: it used `onApplicationShutdown`, which runs after Prisma has disconnected.)

1. The workers stop taking jobs.
2. Running jobs get `JOB_SHUTDOWN_GRACE` (20 s) to finish.
3. Then they are aborted and **handed back to their queue without using an attempt**. The job
   row is `queued` again.

A deploy during a 2-hour transcode therefore doesn't count as a stall. The longest shutdown
is `JOB_SHUTDOWN_GRACE + JOB_ABORT_GRACE`; set the orchestrator's grace period above that.

## 10. Redis

- **`maxmemory-policy noeviction` is required.** Under memory pressure, an evicting policy
  silently deletes queued jobs. Both runtimes warn at startup when the policy is anything
  else (`RedisMemoryPolicyCheck`, which reads `INFO memory`, so it works on managed Redis
  without `CONFIG`).
- **AOF on, `appendfsync everysec`, in production.** A crash loses at most about a second
  of queue writes, and the reconciler repairs that from the database.
- **Local Compose runs the same settings,** so behaviour matches.
- **Tests:** a separate Redis logical database (`TEST_REDIS_URL`, default `REDIS_URL` with
  database 15) and the queue prefix `streaming-test`. Never the dev queues.

## Tests

- **Unit:**
  - the backoff
  - `runAbortable`, which kills a real child process
  - the config
  - the domain transitions
  - the queue mapping
  - the Redis policy check
- **Integration** (real worker module, BullMQ, Redis, PostgreSQL, MinIO, test-only handlers):
  - enqueue after confirmation, under the `ProcessingJob` id
  - a repeated complete call, or a direct duplicate add, is a no-op
  - a failed enqueue fails the complete call, and the retry enqueues
  - an unreachable Redis fails the enqueue within the timeout
  - success
  - retries with measured backoff
  - final failure (asset `failed`, errorCode, outbox event, recorded while BullMQ still
    held the job active)
  - `PROCESSING_FAILED` for an error without a code
  - a timeout that kills child processes
  - the stall limit
  - a shutdown hand-back that uses no attempt
  - **a worker process killed with SIGKILL mid-job, whose job another worker takes over**
  - production wiring: no handlers, and no consumer in the api

## Consequences

- The queue can be lost without losing work. Only the reconciler (Task 14) is needed to
  re-enqueue `queued` jobs from the database.
- **Task 9:** video renditions become separate queue jobs. They need ids derived from the
  `ProcessingJob` id (e.g. `job_…-720p`), and a timeout per rendition.
- **Task 8:** a non-retryable failure (a disguised file) should fail on its first attempt.
  The port has no way to say so yet; add one there rather than retrying a file that will
  never pass.
