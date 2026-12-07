import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import type { ServiceIdentity } from '../../common/logging/context-aware-logger.js';
import type { Runtime } from '../../common/telemetry/metric-catalog.js';
import type { Env } from '../../config/env.schema.js';

/** `OTEL_*`, `METRICS_*` and the service identity (ADR 026). */
export abstract class TelemetrySettings {
  abstract readonly runtime: Runtime;
  abstract readonly service: ServiceIdentity;
  abstract readonly traces: {
    /** OTLP/HTTP traces endpoint (`…/v1/traces`); unset: spans are made but not exported. */
    readonly otlpUrl: string | undefined;
    /** Share of new traces sampled; a parent's decision wins (parent-based). */
    readonly sampleRatio: number;
  };
  abstract readonly metrics: {
    readonly exporter: 'prometheus' | 'otlp';
    /** OTLP/HTTP metrics endpoint (`…/v1/metrics`), for `otlp`. */
    readonly otlpUrl: string | undefined;
    readonly exportIntervalMs: number;
    /** When set, `/metrics` needs `Authorization: Bearer <it>`. */
    readonly bearerToken: string | undefined;
  };
}

/** Production samples a tenth of new traces, every other environment all of them. */
export const DEFAULT_SAMPLE_RATIO = { production: 0.1, other: 1 } as const;

export function serviceIdentity(
  env: Pick<Env, 'SERVICE_VERSION' | 'DEPLOYMENT_ENVIRONMENT' | 'NODE_ENV'>,
  runtime: Runtime,
): ServiceIdentity {
  return {
    name: `streaming-${runtime}`,
    version: env.SERVICE_VERSION ?? packageVersion(),
    environment: env.DEPLOYMENT_ENVIRONMENT ?? env.NODE_ENV,
  };
}

export function telemetrySettingsFromEnv(
  config: ConfigService<Env, true>,
  runtime: Runtime,
): TelemetrySettings {
  const get = <K extends keyof Env>(key: K): Env[K] =>
    config.get(key, { infer: true });
  const service = serviceIdentity(
    {
      SERVICE_VERSION: get('SERVICE_VERSION'),
      DEPLOYMENT_ENVIRONMENT: get('DEPLOYMENT_ENVIRONMENT'),
      NODE_ENV: get('NODE_ENV'),
    },
    runtime,
  );
  const endpoint = get('OTEL_EXPORTER_OTLP_ENDPOINT')?.replace(/\/+$/, '');
  return {
    runtime,
    service,
    traces: {
      otlpUrl: endpoint === undefined ? undefined : `${endpoint}/v1/traces`,
      sampleRatio:
        get('OTEL_TRACES_SAMPLER_RATIO') ??
        (service.environment === 'production'
          ? DEFAULT_SAMPLE_RATIO.production
          : DEFAULT_SAMPLE_RATIO.other),
    },
    metrics: {
      exporter: get('METRICS_EXPORTER'),
      otlpUrl: endpoint === undefined ? undefined : `${endpoint}/v1/metrics`,
      exportIntervalMs: get('METRICS_EXPORT_INTERVAL'),
      bearerToken: get('METRICS_BEARER_TOKEN'),
    },
  };
}

let cachedVersion: string | undefined;

/** The package version, from package.json in the working directory (the app root). */
function packageVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const pkg = JSON.parse(
      readFileSync(join(process.cwd(), 'package.json'), 'utf8'),
    ) as { version?: unknown };
    cachedVersion = typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    cachedVersion = 'unknown';
  }
  return cachedVersion;
}
