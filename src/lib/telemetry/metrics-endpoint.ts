import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Injectable } from '@nestjs/common';
import { OtelMetrics } from './otel-metrics.js';
import { TelemetrySettings } from './telemetry-settings.js';

/**
 * `GET /metrics` (ADR 026 §1), served on each runtime's health port, never on the API port.
 * The port must be reachable only from the monitoring network; `METRICS_BEARER_TOKEN` adds a
 * bearer token on top. With `METRICS_EXPORTER=otlp` nothing is served here (404).
 */
@Injectable()
export class MetricsEndpoint {
  constructor(
    private readonly metrics: OtelMetrics,
    private readonly settings: TelemetrySettings,
  ) {}

  handle(request: IncomingMessage, response: ServerResponse): void {
    const exporter = this.metrics.prometheus;
    if (!exporter) {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('Metrics are pushed over OTLP (METRICS_EXPORTER=otlp)\n');
      return;
    }
    const token = this.settings.metrics.bearerToken;
    if (token !== undefined && !matches(request.headers.authorization, token)) {
      response.writeHead(401, {
        'content-type': 'text/plain',
        'www-authenticate': 'Bearer realm="metrics"',
      });
      response.end('Unauthorized\n');
      return;
    }
    exporter.getMetricsRequestHandler(request, response);
  }
}

function matches(header: string | undefined, token: string): boolean {
  const presented = /^Bearer (.+)$/.exec(header ?? '')?.[1];
  if (presented === undefined) return false;
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(token, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
