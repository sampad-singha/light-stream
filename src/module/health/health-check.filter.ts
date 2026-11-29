import {
  Catch,
  HttpException,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Response } from 'express';

/**
 * Keeps Terminus's own readiness body (`{ status, info, error, details }`) on a 503, instead
 * of the API error shape: probes and operators read the per-check detail, and the api and
 * worker runtimes answer identically. Controller-scoped, so it wins over the global filter.
 */
@Catch(HttpException)
export class HealthCheckFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost): void {
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(exception.getStatus())
      .json(exception.getResponse());
  }
}
