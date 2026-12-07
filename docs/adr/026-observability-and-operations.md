# 026 — Observability and operations

- Status: accepted
- Date: 2026-12-06
- Task: 15 (plan Task 15, README §8 "Observable")
- Builds on: ADR 015 (correlation id), ADR 018 (job queue), ADR 022 (outbox, webhooks, scopes),
  ADR 025 (maintenance, leases)
- Changes: ADR 015 (logs carry `assetId`, `jobId` and the trace), ADR 022 (webhooks carry
  `traceparent`), ADR 025 (`ALERT` lines become metrics and rules; run-now; `last_succeeded_at`)
- Operations: [docs/observability.md](../observability.md)

## Context

Operators must see what the service does and fix it without SSH: which queue is behind,
which jobs fail and why, whether Main gets its webhooks, and what happened to one asset.
Until now there were log lines (`ALERT …`) and nothing else.

## 1. Metrics

- **`MetricsPort`** (src/common/telemetry): counters, histograms and observable gauges. The
  adapter is the **OpenTelemetry SDK** (`OtelMetrics`, src/lib/telemetry), in a global
  `TelemetryModule.forRoot(runtime)` imported by each runtime root.
- **Exporter by config, `METRICS_EXPORTER`:**
  - `prometheus` (default): **`GET /metrics` on each runtime's health port, never the API
    port**. The worker's health port is its only HTTP port (`WORKER_HEALTH_PORT`, 3001); the
    api gets its own, **`API_HEALTH_PORT`** (3002), a plain HTTP server with `/metrics` only.
    On `API_PORT` `/metrics` is a 404.
  - `otlp`: pushed to the collector (`OTEL_EXPORTER_OTLP_ENDPOINT` + `/v1/metrics`) every
    `METRICS_EXPORT_INTERVAL` (15 s); `/metrics` answers 404.
  - **The health port must be reachable from the monitoring network only.** On top of that,
    `METRICS_BEARER_TOKEN` (≥ 32 characters) makes `/metrics` require
    `Authorization: Bearer <token>`, compared in constant time.
- **One catalog** (`metric-catalog.ts`): every metric's name, type, labels, unit and runtime.
  Code records through it, and a unit test checks that the alert rules and the dashboard
  use only its names.
  - Names are the Prometheus names, units in the name, counters ending `_total`. The OTLP
    path keeps them as they are (the local collector sets `add_metric_suffixes: false`).
  - Labels are bounded: pipeline, queue, state, outcome, errorCode, job, status code, route
    template. Never an asset id, a job id or a URL.
  - **Counters start at 0** for their known label sets (pipeline × outcome, the three refused
    status codes…), so `increase()` sees the first event. A series that appears at 1 has no
    increase, and its alert would never fire.
- **What is measured, and where:**

| Metric | Type | Recorded by |
|---|---|---|
| `streaming_processing_jobs_total{pipeline,outcome}` | counter | where a job ends in the database (succeeded; `failed_permanent`, `failed_transient`, `failed_lost`) |
| `streaming_processing_failures_total{pipeline,error_code,kind}` | counter | the same, failures only |
| `streaming_processing_step_duration_seconds{pipeline,step,outcome}` | histogram | the pipeline runner, per step attempt |
| `streaming_processing_recoveries_total{pipeline}`, `streaming_processing_lost_total{pipeline}` | counter | the lost-work reconciler |
| `streaming_queue_jobs{queue,state}`, `streaming_queue_oldest_waiting_seconds{queue}` | gauge | the worker, from BullMQ (`JobQueue.stats`) |
| `streaming_outbox_events{status}`, `streaming_outbox_oldest_due_seconds` | gauge | the worker, from the outbox table |
| `streaming_webhook_deliveries_total{outcome}`, `streaming_webhook_refused_total{status_code}` | counter | the dispatcher |
| `streaming_worker_disk_free_ratio`, `streaming_worker_disk_free_bytes` | gauge | the worker's temp volume |
| `streaming_worker_disk_insufficient_total` | counter | a video task giving up on disk |
| `streaming_asset_deletions_total{outcome}` | counter | the delete job |
| `streaming_object_events_dlq_messages` | gauge | Cloudflare's queue metrics API, at most every `CLOUDFLARE_DLQ_POLL_INTERVAL`; only with `CLOUDFLARE_DLQ_QUEUE_ID` |
| `streaming_maintenance_runs_total{job,outcome}`, `streaming_maintenance_last_success_timestamp_seconds{job}`, `streaming_maintenance_interval_seconds{job}` | counter, gauges | the scheduler; last success from the lease table |
| `streaming_ready{runtime}` | gauge | both runtimes: the readiness checks, re-run at most every 30 s |
| `streaming_http_requests_total{method,route,status_code}`, `streaming_http_request_duration_seconds{method,route}` | counter, histogram | the api |

- Gauges are read at collection time, with a 3 s timeout each: a source that is down (Redis,
  the database) is left out of that scrape, the rest still answers. Every worker reports the
  cluster-wide gauges (queues, outbox, maintenance); rules take the max.

## 2. Tracing

- **OpenTelemetry**, behind a **`Tracing`** port: `inSpan(name, { kind, parent, attributes })`
  and `currentCarrier()`. Exported over **OTLP/HTTP** to `OTEL_EXPORTER_OTLP_ENDPOINT` +
  `/v1/traces`; with no endpoint nothing is exported, but ids are still made and propagated.
- **Sampler:** parent-based, with a ratio for new traces: `OTEL_TRACES_SAMPLER_RATIO`, by
  default **1.0, and 0.1 when `DEPLOYMENT_ENVIRONMENT=production`**. A parent's decision
  wins, so Main's sampling decides for its own calls.
- **Propagation: W3C `traceparent` and `tracestate`, plus `baggage`.** `X-Correlation-Id`
  stays as it was (ADR 015), and is carried along with the trace.
- **One upload = one connected trace**, Main's request to the webhook:
  1. the api continues Main's `traceparent` in a server span (or starts a trace without one)
  2. an enqueue is a producer span; the job's data carries **`_trace`** (the carrier) and
     **`_correlationId`**, kept out of the payload consumers see
  3. the worker runs each attempt in a **consumer span** with that parent, and in a request
     context holding the correlation id, the asset id and the job id; each pipeline step is
     a child span
  4. every outbox row stores the trace of the change that wrote it (**`trace_parent`,
     `trace_state`**, migration `20261205160000_observability`); rows from before have none
  5. the dispatcher sends each event in a client span whose parent is the stored context,
     and the webhook carries **`traceparent`** (that span) and `tracestate`
- A trace that isn't sampled still has its id: logs and webhooks carry it.
- Each maintenance run is a trace of its own; so is the processing of an object event that
  arrived without Main.
- Span error messages are redacted like logs (§3).

## 3. Logs

- **JSON to stdout** (`LOG_FORMAT=json`, the default). Every line carries `service.name`
  (`streaming-api`, `streaming-worker`), `service.version` (`SERVICE_VERSION`, default the
  package version), `deployment.environment` (`DEPLOYMENT_ENVIRONMENT`, default
  `NODE_ENV`), and where known `trace_id`, `span_id`, `correlationId`, `assetId` and `jobId`.
  The api learns the asset id from the request path; a job from its payload.
- **Redaction, in both formats**, on every line (`redact.ts`):
  - query strings of URLs (presigned URLs carry their signature there)
  - delivery tokens (`v1.<claims>.<signature>`, also as an edge path segment)
  - `Authorization` values (`Bearer …`, `Basic …`), JWTs, and header lines such as
    `authorization:` and `x-streaming-signature:`
  - webhook signatures (`v1=<hex>`)
  - PEM private keys, passwords in connection URLs, `secret=…`-style pairs
  - **every configured secret value** (env variables named `*SECRET*`, `*TOKEN*`,
    `*PASSWORD*`, `*PRIVATE_KEY*`, `*ACCESS_KEY*`), by value
  - properties with secret names in logged objects (Nest's own `redact` option)
  - A test proves each one, in JSON and in text, and that a JSON line stays valid.

## 4. Alerts

- **Every `ALERT` log line becomes a metric and a rule; the line stays.** Rules are Prometheus
  rule YAML in **ops/alerts/streaming.rules.yml**, each with `severity: page | ticket`, a
  `summary`, a one-line `runbook`, and the `log_line` it mirrors.

| `ALERT` log line | Metric | Rule (severity) |
|---|---|---|
| `ALERT webhook delivery stalled` | `streaming_outbox_oldest_due_seconds` | StreamingOutboxLag (page) |
| `ALERT webhook dead` | `streaming_outbox_events{status="dead"}`, `streaming_webhook_deliveries_total{outcome="dead"}` | StreamingWebhookDeadEvents (ticket) |
| `ALERT webhook endpoint likely misconfigured` | `streaming_webhook_refused_total` | StreamingWebhookEndpointRefusing (page) |
| `ALERT asset … PROCESSING_LOST` | `streaming_processing_lost_total` | StreamingProcessingLost (ticket) |
| `ALERT insufficient worker disk` | `streaming_worker_disk_insufficient_total` | StreamingWorkerDiskInsufficient (ticket) |
| `ALERT maintenance job <name> failed` | `streaming_maintenance_runs_total{outcome="failed"}` | StreamingMaintenanceJobFailing (ticket) |
| `ALERT maintenance job … (asset.delete) failed for good` | `streaming_asset_deletions_total{outcome="failed"}` | StreamingAssetDeletionFailed (ticket) |

## 5. Thresholds

| Rule | Condition | Severity |
|---|---|---|
| StreamingQueueWaitHigh | oldest waiting job in `document` or `image` (file assets use `document`) > 10 min | ticket |
| StreamingVideoQueueWaitHigh | oldest waiting `video` job > 1 h | ticket |
| StreamingProcessingFailureSpike | in 15 min, transient + lost failures > 5 % of finished jobs **and** ≥ 5; permanent excluded | page |
| StreamingOutboxLag | oldest due event > 10 min | page |
| StreamingWebhookDeadEvents | dead events > 0 | ticket |
| StreamingWebhookEndpointRefusing | ≥ 10 answers 401/403/404 in 10 min | page |
| StreamingObjectEventsDeadLetters | DLQ depth > 0 | ticket |
| StreamingProcessingLost | a `PROCESSING_LOST` failure in the last hour | ticket |
| StreamingWorkerDiskLow / Critical | free temp disk < 20 % (5 min) / < 10 % (2 min) | ticket / page |
| StreamingWorkerNotReady | `streaming_ready{runtime="worker"} == 0` or not scraped, for 5 min | page |
| StreamingMaintenanceJobOverdue | no successful run within 3 of the job's intervals | ticket |
| (from `ALERT` lines) disk give-ups, failed maintenance runs, failed deletions | any in the last hour | ticket |

- "Queue wait" is the oldest waiting job's age, from when it was added or last started (a
  retry counts from its previous attempt). BullMQ keeps no "waiting since".
- "Not finished within 3 intervals" reads `maintenance_leases.last_succeeded_at` (new
  column); a job that never succeeded counts from the worker's start, so a job that never
  runs still alerts.

## 6. Admin endpoints

All need **`streaming:admin`**, are in docs/openapi.json, and none runs SQL or Redis
commands given by the caller. Lists page by keyset, newest first: `limit` and
`cursor` = the previous page's `nextCursor` (the last id); a page never repeats or skips.

| Route | What |
|---|---|
| `GET /internal/v1/admin/assets/{id}/history` | the asset; its processing jobs (a page, newest first) with steps and their start and end times, attempts, errors, recoveries and a video's tasks; its references (first 100); its outbox events (newest 100) with delivery state |
| `GET /internal/v1/admin/assets?status=&type=&errorCode=` | assets, newest first |
| `GET /internal/v1/admin/maintenance` | each job: interval, last start, finish, success and result, next run (last start + interval), current lease |
| `POST /internal/v1/admin/maintenance/{job}/run` | 202; a worker runs it through the **same lease**. 409 `MAINTENANCE_JOB_RUNNING` while the lease is held; a worker that finds it taken meanwhile skips it. `{ "dryRun": true }` for GC and the orphan sweep (400 `DRY_RUN_NOT_SUPPORTED` elsewhere); absent, the worker's configured setting |
| `GET /internal/v1/admin/queues` | per queue: waiting, active, delayed, failed, oldest waiting age |
| `GET /internal/v1/admin/outbox?status=dead&eventType=&assetId=` | events with their delivery state; replay stays `POST /admin/events/replay` |

- **Run-now goes through the `maintenance` queue** (job type `maintenance.run`, id
  `maintenance-run-{job}`): the api never runs maintenance itself. A second request while
  one is queued joins it. Unlike a timer, run-now ignores the "80 % of an interval since the
  last start" gap; it never ignores a held lease.
- The `maintenance` queue's consumer moved from the asset module to the maintenance module,
  which owns both job types.
- Maintenance and queues are bounded catalogs (11 jobs, 4 queues): one page, `nextCursor`
  always null.

## 7. Dashboards and the local stack

- **ops/dashboards/streaming-overview.json**: one Grafana dashboard (overview stats,
  processing, queues, webhooks, workers and object events, maintenance, the API), on the
  catalog's names; a test checks it shows every metric.
- **`docker compose --profile observability`** (`npm run observability:up`; off by default):
  OpenTelemetry Collector (OTLP/HTTP on 4318 → Jaeger; OTLP metrics re-exposed for
  Prometheus), Jaeger (UI 16686), Prometheus (9090; scrapes the host's health ports and loads
  ops/alerts), Grafana (3003; provisioned with both data sources and the dashboard).

## Consequences

- Operators answer "what happened to asset X" with one admin call, and see queues, failures,
  webhooks and maintenance on one dashboard; every alert has a runbook line.
- Main must send `traceparent` (and keep `X-Correlation-Id`) to join its traces, and continue
  the trace from the webhook's `traceparent`.
- The api now listens on two ports; deployments must expose `API_HEALTH_PORT` to the
  monitoring network only.
- Older outbox rows have no trace; their webhooks start a new one.
- Metrics are per instance; rules aggregate. A fleet of workers reports the same cluster
  gauges several times (harmless; rules take the max).
