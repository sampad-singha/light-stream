/**
 * A trace context in its W3C wire form (ADR 026 §2): what crosses a process boundary in HTTP
 * headers (`traceparent`, `tracestate`, `baggage`), BullMQ job data and outbox rows.
 */
export interface TraceCarrier {
  traceparent?: string;
  tracestate?: string;
  baggage?: string;
}

export type SpanKind =
  'internal' | 'server' | 'client' | 'producer' | 'consumer';

export type SpanAttributes = Readonly<
  Record<string, string | number | boolean | undefined>
>;

export interface SpanOptions {
  kind?: SpanKind;
  attributes?: SpanAttributes;
  /**
   * Where the span continues a trace from: a carrier from another process (a request's
   * headers, a job's data, an outbox row). Absent: the current context's span, if any.
   */
  parent?: TraceCarrier | null;
}

/** The span a callback runs in. */
export interface ActiveSpan {
  setAttribute(key: string, value: string | number | boolean): void;
  /** Renames the span once more is known (a request's route template). */
  updateName(name: string): void;
  /** Marks the span failed and records the error (message only, never a stack's secrets). */
  recordError(error: unknown): void;
}

/**
 * Port: distributed tracing (ADR 026 §2). The adapter is OpenTelemetry (`src/lib/telemetry`);
 * application code never imports a vendor API.
 */
export abstract class Tracing {
  /**
   * Runs `fn` in a new span, ended when `fn` settles; a rejection is recorded on it and
   * rethrown. Everything `fn` starts (logs, jobs, outbox rows, requests) sees the span.
   */
  abstract inSpan<T>(
    name: string,
    options: SpanOptions,
    fn: (span: ActiveSpan) => Promise<T>,
  ): Promise<T>;

  /** The current context as a carrier, to hand to another process. Empty outside a span. */
  abstract currentCarrier(): TraceCarrier;
}

const NOOP_SPAN: ActiveSpan = {
  setAttribute: () => undefined,
  updateName: () => undefined,
  recordError: () => undefined,
};

/** Traces nothing. For unit tests and code paths built without telemetry. */
export class NoopTracing extends Tracing {
  inSpan<T>(
    _name: string,
    _options: SpanOptions,
    fn: (span: ActiveSpan) => Promise<T>,
  ): Promise<T> {
    return fn(NOOP_SPAN);
  }

  currentCarrier(): TraceCarrier {
    return {};
  }
}

/** Keeps only the carrier fields that hold a string (job data and rows are untyped JSON). */
export function carrierFrom(value: unknown): TraceCarrier | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const carrier: TraceCarrier = {};
  for (const key of ['traceparent', 'tracestate', 'baggage'] as const) {
    const field = record[key];
    if (typeof field === 'string' && field.length > 0 && field.length <= 1024) {
      carrier[key] = field;
    }
  }
  return carrier.traceparent ? carrier : undefined;
}
