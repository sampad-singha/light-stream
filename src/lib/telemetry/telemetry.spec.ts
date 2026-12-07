import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import { ActiveTrace } from '../../common/telemetry/active-trace.js';
import {
  METRIC_DEFINITIONS,
  METRICS,
  type Runtime,
} from '../../common/telemetry/metric-catalog.js';
import { MetricsEndpoint } from './metrics-endpoint.js';
import { OtelMetrics } from './otel-metrics.js';
import { OtelTracing } from './otel-tracing.js';
import type { TelemetrySettings } from './telemetry-settings.js';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_SPAN = '00f067aa0ba902b7';
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0([01])$/;

function settings(
  overrides: {
    runtime?: Runtime;
    sampleRatio?: number;
    bearerToken?: string;
  } = {},
): TelemetrySettings {
  return {
    runtime: overrides.runtime ?? 'worker',
    service: {
      name: 'streaming-worker',
      version: '1.0.0',
      environment: 'test',
    },
    traces: { otlpUrl: undefined, sampleRatio: overrides.sampleRatio ?? 1 },
    metrics: {
      exporter: 'prometheus',
      otlpUrl: undefined,
      exportIntervalMs: 15_000,
      bearerToken: overrides.bearerToken,
    },
  };
}

function tracing(sampleRatio = 1) {
  const exporter = new InMemorySpanExporter();
  const tracer = new OtelTracing(settings({ sampleRatio }), {
    list: [new SimpleSpanProcessor({ exporter })],
  });
  return { tracer, exporter };
}

describe('OtelTracing (ADR 026 §2)', () => {
  it('continues a W3C traceparent: same trace id, the caller as parent', async () => {
    const { tracer, exporter } = tracing();

    const carrier = await tracer.inSpan(
      'POST /uploads',
      {
        kind: 'server',
        parent: { traceparent: `00-${TRACE_ID}-${PARENT_SPAN}-01` },
      },
      () => Promise.resolve(tracer.currentCarrier()),
    );

    const [, traceId, spanId, sampled] = TRACEPARENT.exec(
      carrier.traceparent!,
    )!;
    expect(traceId).toBe(TRACE_ID);
    expect(spanId).not.toBe(PARENT_SPAN);
    expect(sampled).toBe('1');
    const [span] = exporter.getFinishedSpans();
    expect(span!.spanContext().traceId).toBe(TRACE_ID);
    expect(span!.parentSpanContext?.spanId).toBe(PARENT_SPAN);
  });

  it('nests spans and exposes the active ids to the logger', async () => {
    const { tracer } = tracing();
    expect(ActiveTrace.ids()).toBeUndefined();

    await tracer.inSpan('outer', { parent: null }, async () => {
      const outer = ActiveTrace.ids()!;
      await tracer.inSpan('inner', {}, () => {
        const inner = ActiveTrace.ids()!;
        expect(inner.traceId).toBe(outer.traceId);
        expect(inner.spanId).not.toBe(outer.spanId);
        return Promise.resolve();
      });
    });
    expect(ActiveTrace.ids()).toBeUndefined();
  });

  it('starts a new trace for parent null, or a carrier without traceparent', async () => {
    const { tracer } = tracing();
    const ids = new Set<string>();
    for (const parent of [null, {}]) {
      await tracer.inSpan('root', { parent }, () => {
        ids.add(ActiveTrace.ids()!.traceId);
        return Promise.resolve();
      });
    }
    expect(ids.size).toBe(2);
  });

  it('propagates an unsampled trace id (logs and webhooks still carry it)', async () => {
    const { tracer, exporter } = tracing(0);

    const carrier = await tracer.inSpan('root', { parent: null }, () =>
      Promise.resolve(tracer.currentCarrier()),
    );

    expect(carrier.traceparent).toMatch(/-00$/);
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  it('follows a sampled parent even at ratio 0 (parent-based)', async () => {
    const { tracer, exporter } = tracing(0);

    await tracer.inSpan(
      'job',
      { parent: { traceparent: `00-${TRACE_ID}-${PARENT_SPAN}-01` } },
      () => Promise.resolve(),
    );

    expect(exporter.getFinishedSpans()).toHaveLength(1);
  });

  it('records a rejection on the span, redacted, and rethrows it', async () => {
    const { tracer, exporter } = tracing();

    await expect(
      tracer.inSpan('upload', {}, () =>
        Promise.reject(
          new Error('PUT https://s3.example/x?X-Amz-Signature=abc failed'),
        ),
      ),
    ).rejects.toThrow('failed');

    const [span] = exporter.getFinishedSpans();
    expect(span!.status.code).toBe(2); // ERROR
    expect(span!.status.message).not.toContain('X-Amz-Signature');
  });
});

/** Scrapes `/metrics` through the endpoint, as Prometheus would. */
async function scrape(
  endpoint: MetricsEndpoint,
  authorization?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    let status = 200;
    const response = {
      statusCode: 200,
      setHeader: () => response,
      writeHead: (code: number) => {
        status = code;
        return response;
      },
      end: (body?: string) => {
        resolve({
          status: status === 200 ? response.statusCode : status,
          body: body ?? '',
        });
      },
    };
    endpoint.handle(
      {
        headers: { authorization },
        url: '/metrics',
      } as unknown as IncomingMessage,
      response as unknown as ServerResponse,
    );
  });
}

describe('OtelMetrics and /metrics (ADR 026 §1)', () => {
  const opened: OtelMetrics[] = [];
  const metrics = (s: TelemetrySettings) => {
    const m = new OtelMetrics(s);
    opened.push(m);
    return { metrics: m, endpoint: new MetricsEndpoint(m, s) };
  };
  afterAll(() => Promise.all(opened.map((m) => m.onApplicationShutdown())));

  it('exports the worker counters from startup, at 0, with their Prometheus names', async () => {
    const { endpoint } = metrics(settings());

    const { status, body } = await scrape(endpoint);

    expect(status).toBe(200);
    expect(body).toContain(
      'streaming_processing_jobs_total{pipeline="video",outcome="failed_transient"} 0',
    );
    expect(body).toContain(
      'streaming_webhook_refused_total{status_code="401"} 0',
    );
    expect(body).toContain(
      'streaming_processing_lost_total{pipeline="file"} 0',
    );
    expect(body).toContain('streaming_worker_disk_insufficient_total 0');
    expect(body).not.toContain('otel_scope_name');
  });

  it('records counters, histograms and gauges', async () => {
    const { metrics: m, endpoint } = metrics(settings());
    m.counter(METRICS.processingJobs).add(1, {
      pipeline: 'image',
      outcome: 'succeeded',
    });
    m.histogram(METRICS.processingStepDuration).record(0.7, {
      pipeline: 'image',
      step: 'validation',
      outcome: 'succeeded',
    });
    m.gauge(METRICS.outboxOldestDue, (gauge) => gauge.observe(42));
    m.gauge(METRICS.outboxEvents, () =>
      Promise.reject(new Error('database down')),
    );

    const { body } = await scrape(endpoint);

    expect(body).toContain(
      'streaming_processing_jobs_total{pipeline="image",outcome="succeeded"} 1',
    );
    expect(body).toMatch(
      /streaming_processing_step_duration_seconds_bucket\{pipeline="image",step="validation",outcome="succeeded",le="1"\} 1/,
    );
    expect(body).toContain('streaming_outbox_oldest_due_seconds 42');
    // A failing source is left out; the rest of the scrape still works.
    expect(body).not.toContain('streaming_outbox_events{');
  });

  it('shows no worker series in the api', async () => {
    const { endpoint } = metrics(settings({ runtime: 'api' }));

    const { body } = await scrape(endpoint);

    for (const definition of METRIC_DEFINITIONS) {
      if (!definition.runtimes.includes('api')) {
        expect(body).not.toContain(`${definition.name}{`);
      }
    }
  });

  it('needs the bearer token when one is configured', async () => {
    const token = 'metrics-token-0123456789abcdef0123456789';
    const { endpoint } = metrics(settings({ bearerToken: token }));

    expect((await scrape(endpoint)).status).toBe(401);
    expect((await scrape(endpoint, 'Bearer wrong-token')).status).toBe(401);
    expect((await scrape(endpoint, `Bearer ${token}`)).status).toBe(200);
  });
});
