/**
 * Every metric the service exports (ADR 026 §1), in one place: the code records them through
 * `MetricsPort`, and the alert rules (ops/alerts) and the dashboard (ops/dashboards) use the
 * same names (a unit test checks both against this list). Names are the Prometheus names:
 * counters end in `_total`, units are in the name (`_seconds`, `_bytes`, `_ratio`).
 *
 * Labels are bounded sets: never an asset id, a job id or a URL.
 */
export type Runtime = 'api' | 'worker';

interface Definition {
  readonly name: string;
  readonly description: string;
  readonly labels: readonly string[];
  /** Which runtimes export it. */
  readonly runtimes: readonly Runtime[];
}

export interface CounterDefinition extends Definition {
  readonly kind: 'counter';
  /**
   * Label sets exported at 0 from startup, so an alert on `increase()` sees the first event
   * (a series that appears at 1 has no increase).
   */
  readonly initial?: readonly Readonly<Record<string, string>>[];
}

export interface HistogramDefinition extends Definition {
  readonly kind: 'histogram';
  readonly buckets: readonly number[];
}

export interface GaugeDefinition extends Definition {
  readonly kind: 'gauge';
}

export type MetricDefinition =
  CounterDefinition | HistogramDefinition | GaugeDefinition;

const PIPELINES = ['video', 'document', 'image', 'file'] as const;
const JOB_OUTCOMES = [
  'succeeded',
  'failed_permanent',
  'failed_transient',
  'failed_lost',
] as const;

const product = <A extends string, B extends string>(
  a: { key: A; values: readonly string[] },
  b: { key: B; values: readonly string[] },
) =>
  a.values.flatMap((x) =>
    b.values.map((y) => ({ [a.key]: x, [b.key]: y }) as Record<string, string>),
  );

const worker: readonly Runtime[] = ['worker'];
const api: readonly Runtime[] = ['api'];
const both: readonly Runtime[] = ['api', 'worker'];

export const METRICS = {
  // --- Processing (worker) ---
  processingJobs: {
    kind: 'counter',
    name: 'streaming_processing_jobs_total',
    description:
      'Processing jobs that finished, by pipeline and outcome (succeeded, failed_permanent: the file is the problem, failed_transient, failed_lost: the worker or the queue lost it)',
    labels: ['pipeline', 'outcome'],
    runtimes: worker,
    initial: product(
      { key: 'pipeline', values: PIPELINES },
      { key: 'outcome', values: JOB_OUTCOMES },
    ),
  },
  processingFailures: {
    kind: 'counter',
    name: 'streaming_processing_failures_total',
    description:
      'Processing jobs that failed for good, by pipeline, errorCode and kind (permanent, transient, lost)',
    labels: ['pipeline', 'error_code', 'kind'],
    runtimes: worker,
  },
  processingRecoveries: {
    kind: 'counter',
    name: 'streaming_processing_recoveries_total',
    description:
      'Lost processing jobs replaced by a new job that resumes them (ADR 025)',
    labels: ['pipeline'],
    runtimes: worker,
    initial: PIPELINES.map((pipeline) => ({ pipeline })),
  },
  processingLost: {
    kind: 'counter',
    name: 'streaming_processing_lost_total',
    description:
      'Assets failed with PROCESSING_LOST: their processing was lost too many times',
    labels: ['pipeline'],
    runtimes: worker,
    initial: PIPELINES.map((pipeline) => ({ pipeline })),
  },
  processingStepDuration: {
    kind: 'histogram',
    name: 'streaming_processing_step_duration_seconds',
    description: 'Duration of one pipeline step attempt',
    labels: ['pipeline', 'step', 'outcome'],
    runtimes: worker,
    buckets: [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600],
  },
  workerDiskInsufficient: {
    kind: 'counter',
    name: 'streaming_worker_disk_insufficient_total',
    description:
      'Video tasks failed because no worker had the disk they need, after waiting the maximum',
    labels: [],
    runtimes: worker,
    initial: [{}],
  },
  workerDiskFreeRatio: {
    kind: 'gauge',
    name: 'streaming_worker_disk_free_ratio',
    description: 'Share of the worker temp volume free for this process (0-1)',
    labels: [],
    runtimes: worker,
  },
  workerDiskFreeBytes: {
    kind: 'gauge',
    name: 'streaming_worker_disk_free_bytes',
    description: 'Bytes of the worker temp volume free for this process',
    labels: [],
    runtimes: worker,
  },

  // --- Queues (worker) ---
  queueJobs: {
    kind: 'gauge',
    name: 'streaming_queue_jobs',
    description:
      'Jobs in each queue by state (waiting, active, delayed, failed)',
    labels: ['queue', 'state'],
    runtimes: worker,
  },
  queueOldestWaiting: {
    kind: 'gauge',
    name: 'streaming_queue_oldest_waiting_seconds',
    description: 'Age of the oldest job waiting in each queue (0: none)',
    labels: ['queue'],
    runtimes: worker,
  },

  // --- Deletion (worker) ---
  assetDeletions: {
    kind: 'counter',
    name: 'streaming_asset_deletions_total',
    description:
      'Asset delete jobs that finished: deleted, or failed for good (the asset stays deleting)',
    labels: ['outcome'],
    runtimes: worker,
    initial: [{ outcome: 'deleted' }, { outcome: 'failed' }],
  },

  // --- Webhooks and the outbox (worker) ---
  webhookDeliveries: {
    kind: 'counter',
    name: 'streaming_webhook_deliveries_total',
    description:
      'Webhook delivery attempts by result: delivered, retried, dead',
    labels: ['outcome'],
    runtimes: worker,
    initial: [
      { outcome: 'delivered' },
      { outcome: 'retried' },
      { outcome: 'dead' },
    ],
  },
  webhookRefused: {
    kind: 'counter',
    name: 'streaming_webhook_refused_total',
    description:
      'Webhook attempts Main answered 401, 403 or 404: the URL or the signing keys are likely wrong',
    labels: ['status_code'],
    runtimes: worker,
    initial: [
      { status_code: '401' },
      { status_code: '403' },
      { status_code: '404' },
    ],
  },
  outboxEvents: {
    kind: 'gauge',
    name: 'streaming_outbox_events',
    description: 'Outbox events by status (pending, dead)',
    labels: ['status'],
    runtimes: worker,
  },
  outboxOldestDue: {
    kind: 'gauge',
    name: 'streaming_outbox_oldest_due_seconds',
    description:
      'How long the oldest due webhook event has waited to be sent (0: none due)',
    labels: [],
    runtimes: worker,
  },

  // --- Object events (worker) ---
  objectEventsDlq: {
    kind: 'gauge',
    name: 'streaming_object_events_dlq_messages',
    description:
      'Messages in the object-event dead-letter queue (Cloudflare); exported only when CLOUDFLARE_DLQ_QUEUE_ID is set',
    labels: [],
    runtimes: worker,
  },

  // --- Maintenance (worker) ---
  maintenanceRuns: {
    kind: 'counter',
    name: 'streaming_maintenance_runs_total',
    description:
      'Maintenance job runs on this instance by outcome (succeeded, failed)',
    labels: ['job', 'outcome'],
    runtimes: worker,
  },
  maintenanceLastSuccess: {
    kind: 'gauge',
    name: 'streaming_maintenance_last_success_timestamp_seconds',
    description:
      'When each maintenance job last finished without error (unix seconds; the worker start if never)',
    labels: ['job'],
    runtimes: worker,
  },
  maintenanceInterval: {
    kind: 'gauge',
    name: 'streaming_maintenance_interval_seconds',
    description: 'Each maintenance job interval',
    labels: ['job'],
    runtimes: worker,
  },

  // --- Both runtimes ---
  ready: {
    kind: 'gauge',
    name: 'streaming_ready',
    description:
      'Whether the readiness checks pass (1) or not (0), re-checked every 30 s',
    labels: ['runtime'],
    runtimes: both,
  },

  // --- Internal API (api) ---
  httpRequests: {
    kind: 'counter',
    name: 'streaming_http_requests_total',
    description: 'Internal API requests by method, route and status code',
    labels: ['method', 'route', 'status_code'],
    runtimes: api,
  },
  httpRequestDuration: {
    kind: 'histogram',
    name: 'streaming_http_request_duration_seconds',
    description: 'Internal API request duration',
    labels: ['method', 'route'],
    runtimes: api,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  },
} as const satisfies Record<string, MetricDefinition>;

export const METRIC_DEFINITIONS: readonly MetricDefinition[] =
  Object.values(METRICS);

/**
 * The series names a Prometheus scrape shows for a metric: a histogram's `_bucket`, `_sum`
 * and `_count`, otherwise the name itself.
 */
export function seriesNames(definition: MetricDefinition): string[] {
  return definition.kind === 'histogram'
    ? ['_bucket', '_sum', '_count'].map((s) => `${definition.name}${s}`)
    : [definition.name];
}
