import {
  Injectable,
  Optional,
  type OnApplicationShutdown,
} from '@nestjs/common';
import {
  context,
  defaultTextMapGetter,
  defaultTextMapSetter,
  isSpanContextValid,
  ROOT_CONTEXT,
  SpanKind as OtelSpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import { createRedactor } from '../../common/logging/redact.js';
import { ActiveTrace } from '../../common/telemetry/active-trace.js';
import {
  Tracing,
  type ActiveSpan,
  type SpanAttributes,
  type SpanKind,
  type SpanOptions,
  type TraceCarrier,
} from '../../common/telemetry/tracing.port.js';
import { telemetryResource } from './telemetry-resource.js';
import { TelemetrySettings } from './telemetry-settings.js';

const KINDS: Record<SpanKind, OtelSpanKind> = {
  internal: OtelSpanKind.INTERNAL,
  server: OtelSpanKind.SERVER,
  client: OtelSpanKind.CLIENT,
  producer: OtelSpanKind.PRODUCER,
  consumer: OtelSpanKind.CONSUMER,
};

/** Span processors added by tests (an in-memory exporter); none in the runtimes. */
export abstract class ExtraSpanProcessors {
  abstract readonly list: readonly SpanProcessor[];
}

/** Error messages on spans are redacted like log lines: a trace backend is no safer. */
const redactor = createRedactor();

let contextManagerInstalled = false;

/**
 * The context manager is process-wide (OpenTelemetry keeps one): installed once, so every
 * tracer, and the logger, see the same active span across `await`s.
 */
function installContextManager(): void {
  if (contextManagerInstalled) return;
  context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable(),
  );
  contextManagerInstalled = true;
  ActiveTrace.register(() => {
    const spanContext = trace.getSpan(context.active())?.spanContext();
    return spanContext && isSpanContextValid(spanContext)
      ? { traceId: spanContext.traceId, spanId: spanContext.spanId }
      : undefined;
  });
}

/**
 * `Tracing` on the OpenTelemetry SDK (ADR 026 §2): W3C trace context and baggage, a
 * parent-based ratio sampler, OTLP/HTTP export when an endpoint is configured. A trace id
 * exists and propagates even when the trace isn't sampled, so logs and the webhook still
 * carry it.
 */
@Injectable()
export class OtelTracing extends Tracing implements OnApplicationShutdown {
  private readonly provider: TracerProvider;
  private readonly tracer: Tracer;
  private readonly propagator = new CompositePropagator({
    propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
  });

  constructor(
    settings: TelemetrySettings,
    @Optional() extra?: ExtraSpanProcessors,
  ) {
    super();
    installContextManager();
    const processors: SpanProcessor[] = [...(extra?.list ?? [])];
    if (settings.traces.otlpUrl !== undefined) {
      processors.push(
        new BatchSpanProcessor({
          exporter: new OTLPTraceExporter({ url: settings.traces.otlpUrl }),
        }),
      );
    }
    this.provider = new TracerProvider({
      resource: telemetryResource(settings),
      sampler: new ParentBasedSampler({
        root: new TraceIdRatioBasedSampler(settings.traces.sampleRatio),
      }),
      spanProcessors: processors,
    });
    this.tracer = this.provider.getTracer(settings.service.name);
  }

  inSpan<T>(
    name: string,
    options: SpanOptions,
    fn: (span: ActiveSpan) => Promise<T>,
  ): Promise<T> {
    const parent =
      options.parent === undefined
        ? context.active()
        : options.parent === null
          ? ROOT_CONTEXT
          : this.propagator.extract(
              ROOT_CONTEXT,
              options.parent,
              defaultTextMapGetter,
            );
    return this.tracer.startActiveSpan(
      name,
      {
        kind: KINDS[options.kind ?? 'internal'],
        attributes: attributes(options.attributes),
      },
      parent,
      async (span) => {
        try {
          return await fn(wrap(span));
        } catch (error) {
          recordError(span, error);
          throw error;
        } finally {
          span.end();
        }
      },
    );
  }

  currentCarrier(): TraceCarrier {
    const carrier: Record<string, string> = {};
    this.propagator.inject(context.active(), carrier, defaultTextMapSetter);
    if (!carrier.traceparent) return {};
    return {
      traceparent: carrier.traceparent,
      ...(carrier.tracestate ? { tracestate: carrier.tracestate } : {}),
      ...(carrier.baggage ? { baggage: carrier.baggage } : {}),
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.provider.shutdown().catch(() => undefined);
  }
}

function wrap(span: Span): ActiveSpan {
  return {
    setAttribute: (key, value) => {
      span.setAttribute(key, value);
    },
    updateName: (name) => {
      span.updateName(name);
    },
    recordError: (error) => recordError(span, error),
  };
}

function recordError(span: Span, error: unknown): void {
  const message = redactor.text(
    error instanceof Error ? error.message : String(error),
  );
  span.recordException({
    name: error instanceof Error ? error.name : 'Error',
    message,
  });
  span.setStatus({ code: SpanStatusCode.ERROR, message });
}

function attributes(input: SpanAttributes | undefined): Attributes {
  const out: Attributes = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}
