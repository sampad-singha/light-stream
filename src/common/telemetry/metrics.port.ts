import type {
  CounterDefinition,
  GaugeDefinition,
  HistogramDefinition,
} from './metric-catalog.js';

export type MetricLabels = Readonly<Record<string, string | number>>;

export interface Counter {
  add(value: number, labels?: MetricLabels): void;
}

export interface Histogram {
  record(value: number, labels?: MetricLabels): void;
}

/** What a gauge's callback reports, once per collection (a scrape or an OTLP export). */
export interface GaugeObservation {
  observe(value: number, labels?: MetricLabels): void;
}

export type GaugeCallback = (
  observation: GaugeObservation,
) => void | Promise<void>;

/**
 * Port: metrics (ADR 026 §1). The adapter is the OpenTelemetry SDK, exporting to Prometheus
 * (`/metrics` on the health port) or OTLP. Every instrument is defined once, in
 * `metric-catalog.ts`, which the alert rules and the dashboard use too.
 */
export abstract class MetricsPort {
  abstract counter(definition: CounterDefinition): Counter;
  abstract histogram(definition: HistogramDefinition): Histogram;
  /**
   * Registers an observable gauge: `callback` runs at each collection. It must be quick, or
   * cache: a slow source slows every scrape.
   */
  abstract gauge(definition: GaugeDefinition, callback: GaugeCallback): void;
}

const NOOP_COUNTER: Counter = { add: () => undefined };
const NOOP_HISTOGRAM: Histogram = { record: () => undefined };

/** Records nothing. For unit tests. */
export class NoopMetrics extends MetricsPort {
  counter(): Counter {
    return NOOP_COUNTER;
  }

  histogram(): Histogram {
    return NOOP_HISTOGRAM;
  }

  gauge(): void {}
}
