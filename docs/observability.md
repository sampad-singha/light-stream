# Observability and operations

Metrics, traces, logs, alerts and the admin views, for whoever runs the service.
Decisions: [ADR 026](adr/026-observability-and-operations.md).

## Ports

| Process | Port | Serves |
|---|---|---|
| api | `API_PORT` (3000) | the internal API for Main, `/health/live`, `/health/ready`. **Never `/metrics`** |
| api | `API_HEALTH_PORT` (3002) | `GET /metrics` only |
| worker | `WORKER_HEALTH_PORT` (3001) | `/health/live`, `/health/ready`, `GET /metrics` |

**Expose the health ports to the monitoring network only** (a separate Kubernetes port not in
the Service the ingress uses, a security group, …). For a second lock, set
`METRICS_BEARER_TOKEN` (≥ 32 random characters, never in git) and give Prometheus the same
token (`authorization: { credentials: … }` in the scrape config).

## Config

| Variable | Default | |
|---|---|---|
| `METRICS_EXPORTER` | `prometheus` | or `otlp`: pushed to the collector; `/metrics` then answers 404 |
| `METRICS_EXPORT_INTERVAL` | 15 s | push interval for `otlp` |
| `METRICS_BEARER_TOKEN` | unset | `/metrics` needs `Authorization: Bearer <it>` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | the collector's OTLP/HTTP base URL, e.g. `http://otel-collector:4318`; unset: no trace export |
| `OTEL_TRACES_SAMPLER_RATIO` | 1.0 (0.1 in production) | share of new traces kept; Main's decision wins for its calls |
| `SERVICE_VERSION` | package.json version | set to the image tag |
| `DEPLOYMENT_ENVIRONMENT` | `NODE_ENV` | `staging`, `production`…: in logs, traces, metrics, and picks the default sampling |
| `CLOUDFLARE_DLQ_QUEUE_ID` | unset | the object-event dead-letter queue, for its depth metric (token: Queues read) |
| `CLOUDFLARE_DLQ_POLL_INTERVAL` | 1 min | how often its depth is read |
| `LOG_FORMAT`, `LOG_LEVEL` | `json`, `log` | as before |

## Metrics

The full list, with what records each: ADR 026 §1, and in code
`src/common/telemetry/metric-catalog.ts` (the only place a metric is defined). Useful
queries:

```promql
# Queue backlog and age
max by (queue, state) (streaming_queue_jobs)
max by (queue) (streaming_queue_oldest_waiting_seconds)
# Failures not caused by the file, by errorCode, last hour
sum by (error_code) (increase(streaming_processing_failures_total{kind!="permanent"}[1h]))
# Slowest steps
histogram_quantile(0.95, sum by (le, pipeline, step) (rate(streaming_processing_step_duration_seconds_bucket[15m])))
# Webhooks
sum by (outcome) (rate(streaming_webhook_deliveries_total[5m]))
max(streaming_outbox_oldest_due_seconds)
```

Every worker reports the cluster-wide gauges (queues, outbox, maintenance); take the `max`.

## Alerts

Rules: [ops/alerts/streaming.rules.yml](../ops/alerts/streaming.rules.yml) (Prometheus rule
format; load it into Prometheus or convert for your alerting tool). Each has `severity:
page | ticket` and a `runbook` line. The `ALERT …` log lines stay, and each has its rule.

| Rule | Severity | When | First thing to do |
|---|---|---|---|
| StreamingQueueWaitHigh | ticket | oldest document/image job waits > 10 min | `GET /admin/queues`; workers up and ready? add workers |
| StreamingVideoQueueWaitHigh | ticket | oldest video job waits > 1 h | video workers saturated or short of disk; scale them |
| StreamingProcessingFailureSpike | **page** | > 5 % and ≥ 5 transient/lost failures in 15 min | failures by `error_code`; storage, FFmpeg, worker logs; `GET /admin/assets?status=failed&errorCode=…` |
| StreamingProcessingLost | ticket | an asset failed with `PROCESSING_LOST` | why do workers lose jobs (crash, OOM, Redis flush)? then retry the asset (admin) |
| StreamingOutboxLag | **page** | a webhook due for > 10 min and not sent | a worker runs the dispatcher (`WEBHOOK_URL`, `WEBHOOK_DISPATCHER_ENABLED`)? Main up? `GET /admin/outbox?status=pending` |
| StreamingWebhookDeadEvents | ticket | dead events > 0 | `GET /admin/outbox?status=dead`; fix, then `POST /admin/events/replay`; silence for events Main rejected for good |
| StreamingWebhookEndpointRefusing | **page** | ≥ 10 answers 401/403/404 in 10 min | `WEBHOOK_URL`, and Main has the current signing key (docs/webhooks.md) |
| StreamingObjectEventsDeadLetters | ticket | DLQ depth > 0 | inspect the messages (docs/object-events.md); uploads are still confirmed by Main's call or the missed-upload sweep |
| StreamingWorkerDiskLow / Critical | ticket / **page** | temp disk free < 20 % / < 10 % | leftover workspaces? grow the volume (docs/processing.md) |
| StreamingWorkerDiskInsufficient | ticket | a video gave up waiting for disk | grow the video workers' disk, then retry the asset |
| StreamingWorkerNotReady | **page** | not ready (or not scraped) for 5 min | `/health/ready` on its health port names the failing dependency |
| StreamingMaintenanceJobOverdue | ticket | no success within 3 intervals | `GET /admin/maintenance`: last result, lease; is the scheduler on (`MAINTENANCE_ENABLED`)? |
| StreamingMaintenanceJobFailing | ticket | a maintenance run failed | its `lastResult`; fix, then `POST /admin/maintenance/{job}/run` |
| StreamingAssetDeletionFailed | ticket | a delete job failed for good | it's re-driven within 15 min; storage access, the edge deny list |

## Traces

- The api continues Main's W3C `traceparent` (and `tracestate`, `baggage`); without one it
  starts a trace. `X-Correlation-Id` works as before and is carried along.
- One upload is one trace: Main's call → the api's span → the queue job (`enqueue …`,
  `process …`, one `step …` span per pipeline step) → the outbox row → the webhook
  (`webhook asset.…`), whose `traceparent` header Main continues.
- In Jaeger (or your backend), search by the `asset.id` attribute, or take the `trace_id`
  from any log line of that asset.
- Production keeps 10 % of new traces; logs carry the trace id either way.

## Logs

JSON, one line per event, on stdout. Fields: `level`, `timestamp`, `context`, `message`,
`service.name`, `service.version`, `deployment.environment`, and where known `trace_id`,
`span_id`, `correlationId`, `assetId`, `jobId`.

Secrets are masked as `[REDACTED]` on every line: URL query strings (presigned URLs),
delivery tokens, `Authorization` values and JWTs, webhook signatures, private keys,
passwords in connection URLs, and the value of every configured secret
(`src/common/logging/redact.ts`). Don't log a secret on purpose anyway.

## Admin views (no SSH)

Every route needs a token with `streaming:admin` (locally: `npm run token:dev -- --admin`).
Lists are newest first; pass `nextCursor` as `cursor` for the next page.

```bash
TOKEN=$(npm run -s token:dev -- --admin)
H="Authorization: Bearer $TOKEN"
curl -H "$H" localhost:3000/internal/v1/admin/assets/ast_…/history       # jobs, steps, tasks, references, events
curl -H "$H" "localhost:3000/internal/v1/admin/assets?status=failed&errorCode=PROCESSING_LOST"
curl -H "$H" localhost:3000/internal/v1/admin/queues
curl -H "$H" "localhost:3000/internal/v1/admin/outbox?status=dead"
curl -H "$H" localhost:3000/internal/v1/admin/maintenance
curl -H "$H" -H 'content-type: application/json' -d '{"dryRun":true}' \
  localhost:3000/internal/v1/admin/maintenance/collect-unattached-assets/run
```

- **Run-now** is queued for a worker, which runs the job through its lease: 409
  `MAINTENANCE_JOB_RUNNING` if it's running now; if another instance takes it in the meantime
  the queued run is skipped (logged). `dryRun` only for `collect-unattached-assets` and
  `sweep-orphan-objects`.
- Then: retry a failed asset (`POST /internal/v1/assets/{id}/retry`), replay webhooks
  (`POST /internal/v1/admin/events/replay`), block an asset at the edge
  (`POST /internal/v1/admin/assets/{id}/block`).

## Local stack

```bash
npm run observability:up     # collector, Jaeger, Prometheus, Grafana (profile "observability")
# .env: OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
npm run start:api:dev & npm run start:worker:dev
```

- Grafana http://localhost:3003 (anonymous viewer; the overview dashboard opens by default),
  Prometheus http://localhost:9090 (targets: the host's ports 3001 and 3002; the alert rules
  are loaded), Jaeger http://localhost:16686.
- Host ports are overridable (`GRAFANA_HOST_PORT`, `PROMETHEUS_HOST_PORT`,
  `JAEGER_UI_HOST_PORT`, `OTLP_HTTP_HOST_PORT`). `npm run observability:down` stops them.
- The dashboard is [ops/dashboards/streaming-overview.json](../ops/dashboards/streaming-overview.json);
  import it into any Grafana with a Prometheus data source of uid `prometheus`.
