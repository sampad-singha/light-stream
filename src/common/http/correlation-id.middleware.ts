import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { IdGenerator } from '../id/id-generator.js';
import { RequestContext } from '../request-context/request-context.js';

export const CORRELATION_ID_HEADER = 'X-Correlation-Id';

/** What we accept from Main. Anything else is replaced: it would land in logs and headers. */
const VALID_CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function acceptCorrelationId(value: unknown): string | undefined {
  return typeof value === 'string' && VALID_CORRELATION_ID.test(value)
    ? value
    : undefined;
}

/**
 * Accepts Main's `X-Correlation-Id` (or generates `req_…`), echoes it on the response and
 * keeps it in the request context for logs, error bodies and, later, jobs and webhooks.
 * Middleware runs before guards, so even a 401 carries it.
 */
@Injectable()
export class CorrelationIdMiddleware implements NestMiddleware {
  constructor(private readonly ids: IdGenerator) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const correlationId =
      acceptCorrelationId(req.header(CORRELATION_ID_HEADER)) ??
      this.ids.generate('req');
    res.setHeader(CORRELATION_ID_HEADER, correlationId);
    RequestContext.run({ correlationId }, () => next());
  }
}
