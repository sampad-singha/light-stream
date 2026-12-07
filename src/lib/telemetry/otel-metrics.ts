import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import type {
  Counter as OtelCounter,
  Histogram as OtelHistogram,
  Meter,
} from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  type IMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  METRIC_DEFINITIONS,
  type CounterDefinition,
  type GaugeDefinition,
  type HistogramDefinition,
} from '../../common/telemetry/metric-catalog.js';
import {
  MetricsPort,
  type Counter,
  type GaugeCallback,
  type Histogram,
  type MetricLabels,
} from '../../common/telemetry/metrics.port.js';
import { telemetryResource } from './telemetry-resource.js';
import { TelemetrySettings } from './telemetry-settings.js';

/** A gauge whose source doesn't answer within this is left out of the scrape. */
const GAUGE_TIMEOUT_MS = 3_000;

/**
 * `MetricsPort` on the OpenTelemetry SDK (ADR 026 §1). The reader is chosen by
 * `METRICS_EXPORTER`: Prometheus (pulled from `/metrics` on the health port; this adapter
 * starts no server of its own) or OTLP/HTTP (pushed every `METRICS_EXPORT_INTERVAL`).
 *
 * Counters of this runtime are created at startup with their `initial` label sets at 0, so
 * every series an alert needs exists before its first event.
 */
@Injectable()
export class OtelMetrics extends MetricsPort implements OnApplicationShutdown {
  private readonly logger = new Logger('Metrics');
  /** Set for `METRICS_EXPORTER=prometheus`: serves `/metrics`. */
  readonly prometheus: PrometheusExporter | undefined;
  private readonly provider: MeterProvider;
  private readonly meter: Meter;
  private readonly counters = new Map<string, OtelCounter>();
  private readonly histograms = new Map<string, OtelHistogram>();
  private readonly gauges = new Set<string>();

  constructor(private readonly settings: TelemetrySettings) {
    super();
    let reader: IMetricReader;
    if (settings.metrics.exporter === 'prometheus') {
      this.prometheus = new PrometheusExporter({
        preventServerStart: true,
        withoutScopeInfo: true,
      });
      reader = this.prometheus;
    } else {
      reader = new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: settings.metrics.otlpUrl }),
        exportIntervalMillis: settings.metrics.exportIntervalMs,
      });
    }
    this.provider = new MeterProvider({
      resource: telemetryResource(settings),
      readers: [reader],
    });
    this.meter = this.provider.getMeter(settings.service.name);
    for (const definition of METRIC_DEFINITIONS) {
      if (
        definition.kind === 'counter' &&
        definition.runtimes.includes(settings.runtime)
      ) {
        this.counter(definition);
      }
    }
  }

  counter(definition: CounterDefinition): Counter {
    let counter = this.counters.get(definition.name);
    if (!counter) {
      counter = this.meter.createCounter(definition.name, {
        description: definition.description,
      });
      // Only this runtime's own series start at 0: the api shows no worker counters.
      if (definition.runtimes.includes(this.settings.runtime)) {
        for (const labels of definition.initial ?? []) counter.add(0, labels);
      }
      this.counters.set(definition.name, counter);
    }
    const instrument = counter;
    return {
      add: (value: number, labels?: MetricLabels) =>
        instrument.add(value, labels),
    };
  }

  histogram(definition: HistogramDefinition): Histogram {
    let histogram = this.histograms.get(definition.name);
    if (!histogram) {
      histogram = this.meter.createHistogram(definition.name, {
        description: definition.description,
        advice: { explicitBucketBoundaries: [...definition.buckets] },
      });
      this.histograms.set(definition.name, histogram);
    }
    const instrument = histogram;
    return {
      record: (value: number, labels?: MetricLabels) =>
        instrument.record(value, labels),
    };
  }

  gauge(definition: GaugeDefinition, callback: GaugeCallback): void {
    if (this.gauges.has(definition.name)) {
      throw new Error(`Gauge ${definition.name} is registered twice`);
    }
    this.gauges.add(definition.name);
    const gauge = this.meter.createObservableGauge(definition.name, {
      description: definition.description,
    });
    gauge.addCallback(async (result) => {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          callback({
            observe: (value, labels) => result.observe(value, labels),
          }),
          new Promise((_, reject) => {
            timer = setTimeout(
              () =>
                reject(new Error(`no answer within ${GAUGE_TIMEOUT_MS} ms`)),
              GAUGE_TIMEOUT_MS,
            );
          }),
        ]);
      } catch (error) {
        // One source down (Redis, the database) must not fail the whole scrape.
        this.logger.warn(
          `Gauge ${definition.name} left out of this collection: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        clearTimeout(timer);
      }
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.provider.shutdown().catch(() => undefined);
  }
}
