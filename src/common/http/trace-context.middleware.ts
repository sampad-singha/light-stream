import { performance } from 'node:perf_hooks';
import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { RequestContext } from '../request-context/request-context.js';
import { METRICS } from '../telemetry/metric-catalog.js';
import { MetricsPort } from '../telemetry/metrics.port.js';
import { carrierFrom, Tracing } from '../telemetry/tracing.port.js';

/** An asset id anywhere in the path: logs and the span get `assetId` before the handler runs. */
const ASSET_ID = /\b(ast_[0-9A-HJKMNP-TV-Z]{26})\b/;

/**
 * Continues Main's trace (ADR 026 §2): a server span whose parent is the request's W3C
 * `traceparent` (and `tracestate`, `baggage`), or a new trace without one. Everything the
 * request does runs in it: logs get `trace_id`, an enqueued job and an outbox row carry it.
 * Also records `streaming_http_requests_total` and the request duration, by route template.
 *
 * Runs after `CorrelationIdMiddleware`, inside its request context.
 */
@Injectable()
export class TraceContextMiddleware implements NestMiddleware {
  private readonly requests;
  private readonly duration;

  constructor(
    private readonly tracing: Tracing,
    metrics: MetricsPort,
  ) {
    this.requests = metrics.counter(METRICS.httpRequests);
    this.duration = metrics.histogram(METRICS.httpRequestDuration);
  }

  use(req: Request, res: Response, next: NextFunction): void {
    const started = performance.now();
    const assetId = ASSET_ID.exec(req.path)?.[1];
    if (assetId) RequestContext.setAssetId(assetId);
    const parent =
      carrierFrom({
        traceparent: req.header('traceparent'),
        tracestate: req.header('tracestate'),
        baggage: req.header('baggage'),
      }) ?? null;

    void this.tracing.inSpan(
      req.method,
      {
        kind: 'server',
        parent,
        attributes: {
          'http.request.method': req.method,
          'url.path': req.path,
          'correlation.id': RequestContext.correlationId(),
          'asset.id': assetId,
        },
      },
      (span) =>
        new Promise<void>((resolve) => {
          res.once('close', () => {
            // The route template, known once routing ran; none for an unmatched path.
            const route = routeOf(req);
            span.updateName(`${req.method} ${route}`);
            span.setAttribute('http.route', route);
            span.setAttribute('http.response.status_code', res.statusCode);
            if (res.statusCode >= 500) {
              span.recordError(new Error(`HTTP ${res.statusCode}`));
            }
            const labels = { method: req.method, route };
            this.requests.add(1, {
              ...labels,
              status_code: String(res.statusCode),
            });
            this.duration.record((performance.now() - started) / 1000, labels);
            resolve();
          });
          next();
        }),
    );
  }
}

function routeOf(req: Request): string {
  const path = (req.route as { path?: unknown } | undefined)?.path;
  return typeof path === 'string' ? `${req.baseUrl}${path}` : 'unmatched';
}
