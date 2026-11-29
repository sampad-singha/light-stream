import { HttpStatus } from '@nestjs/common';
import { ApiError } from './api-error.js';

/**
 * For contract endpoints that exist (validated, authenticated, documented) but are built in
 * a later task. A 5xx, so an idempotency key used on one is released, not stored.
 */
export function notImplemented(operation: string): ApiError {
  return new ApiError(
    HttpStatus.NOT_IMPLEMENTED,
    'NOT_IMPLEMENTED',
    `${operation} is not implemented yet`,
  );
}
