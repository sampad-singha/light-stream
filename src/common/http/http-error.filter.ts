import {
  Catch,
  HttpException,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Response } from 'express';
import { RequestContext } from '../request-context/request-context.js';
import { toErrorResponse } from './error-response.js';

/**
 * Renders every error as `{ errorCode, message, correlationId, details? }`. Headers set
 * before the throw (`WWW-Authenticate`, `Retry-After`, `Idempotent-Replayed`) are kept.
 */
@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpErrorFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const correlationId = RequestContext.correlationId() ?? 'unknown';
    const { status, body } = toErrorResponse(exception, correlationId);

    if (status >= 500) {
      const context = { errorCode: body.errorCode, correlationId };
      if (exception instanceof HttpException) {
        // Deliberate (e.g. 501 NOT_IMPLEMENTED): worth a line, not an incident.
        this.logger.warn(
          `${status} ${body.errorCode}: ${body.message}`,
          context,
        );
      } else {
        // A bug or an outage: the full stack, never sent to the caller.
        this.logger.error(
          exception instanceof Error
            ? (exception.stack ?? exception.message)
            : String(exception),
          context,
        );
      }
    }
    if (res.headersSent) return;
    res.status(status).json(body);
  }
}
