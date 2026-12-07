import { Module, type DynamicModule } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Runtime } from '../../common/telemetry/metric-catalog.js';
import { MetricsPort } from '../../common/telemetry/metrics.port.js';
import { Tracing } from '../../common/telemetry/tracing.port.js';
import type { Env } from '../../config/env.schema.js';
import { MetricsEndpoint } from './metrics-endpoint.js';
import { OtelMetrics } from './otel-metrics.js';
import { OtelTracing } from './otel-tracing.js';
import {
  TelemetrySettings,
  telemetrySettingsFromEnv,
} from './telemetry-settings.js';

/**
 * Traces and metrics on OpenTelemetry (ADR 026), behind the `Tracing` and `MetricsPort`
 * ports. Global; imported once by each runtime root with its name (`api`, `worker`), which
 * sets `service.name` and which metrics it exports.
 */
@Module({})
export class TelemetryModule {
  static forRoot(runtime: Runtime): DynamicModule {
    return {
      module: TelemetryModule,
      global: true,
      providers: [
        {
          provide: TelemetrySettings,
          inject: [ConfigService],
          useFactory: (config: ConfigService<Env, true>) =>
            telemetrySettingsFromEnv(config, runtime),
        },
        OtelTracing,
        { provide: Tracing, useExisting: OtelTracing },
        OtelMetrics,
        { provide: MetricsPort, useExisting: OtelMetrics },
        MetricsEndpoint,
      ],
      exports: [TelemetrySettings, Tracing, MetricsPort, MetricsEndpoint],
    };
  }
}
