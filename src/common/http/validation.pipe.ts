import { HttpStatus, StandardSchemaValidationPipe } from '@nestjs/common';
import { ApiError } from './api-error.js';

/**
 * Validates every parameter that declares a `{ schema }` (Zod), answering
 * 400 `VALIDATION_FAILED` with each issue's path and message in `details.issues`.
 */
export function createValidationPipe(): StandardSchemaValidationPipe {
  return new StandardSchemaValidationPipe({
    exceptionFactory: (issues) =>
      new ApiError(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_FAILED',
        'Request validation failed',
        {
          issues: issues.map((issue) => ({
            path: (issue.path ?? [])
              .map((segment) =>
                typeof segment === 'object' &&
                segment !== null &&
                'key' in segment
                  ? String(segment.key)
                  : String(segment),
              )
              .join('.'),
            message: issue.message,
          })),
        },
      ),
  });
}
