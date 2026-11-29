import {
  applyDecorators,
  Injectable,
  UseInterceptors,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Idempotent } from '@nestjs/idempotency';
import { ApiHeader } from '@nestjs/swagger';
import { catchError, type Observable } from 'rxjs';
import { DomainError } from '../errors/domain-error.js';
import { toApiError } from './error-response.js';

/**
 * Rethrows a domain error as the `ApiError` the global filter would render it as.
 *
 * `@nestjs/idempotency` decides what to store from the exception it sees, and only an
 * `HttpException` has a status; a `DomainError` looks like a 500 to it, so a deterministic
 * 4xx such as `UPLOAD_TOO_LARGE` would never be stored. Route-scoped, this runs inside the
 * global idempotency interceptor and converts the error before it gets there.
 */
@Injectable()
export class DomainErrorsAsHttpInterceptor implements NestInterceptor {
  intercept(
    _context: ExecutionContext,
    next: CallHandler,
  ): Observable<unknown> {
    return next.handle().pipe(
      catchError((error: unknown) => {
        throw error instanceof DomainError
          ? (toApiError(error) ?? error)
          : error;
      }),
    );
  }
}

/**
 * For every POST that creates something (ADR 014): requires an `Idempotency-Key`, stores
 * successes and deterministic 4xx (domain errors included), and documents the header.
 */
export function IdempotentCreate() {
  return applyDecorators(
    Idempotent({ required: true }),
    UseInterceptors(DomainErrorsAsHttpInterceptor),
    ApiHeader({
      name: 'Idempotency-Key',
      required: true,
      description:
        '1–255 printable ASCII characters, unique per create request; reuse it to retry',
    }),
  );
}
