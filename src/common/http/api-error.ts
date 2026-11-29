import { HttpException } from '@nestjs/common';

/**
 * An HTTP error with a stable `errorCode`, rendered by `HttpErrorFilter` as
 * `{ errorCode, message, correlationId, details? }`. Never change an existing code.
 */
export class ApiError extends HttpException {
  constructor(
    status: number,
    readonly errorCode: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super({ errorCode, message, ...(details ? { details } : {}) }, status);
  }
}
