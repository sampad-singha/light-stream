import { applyDecorators } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import { z } from 'zod';

/** The error body of every endpoint (README §7.1), for the OpenAPI contract. */
export const errorResponseSchema = z
  .object({
    errorCode: z
      .string()
      .describe('Stable, machine-readable code, e.g. ASSET_NOT_FOUND'),
    message: z.string().describe('Human-readable explanation; not for parsing'),
    correlationId: z
      .string()
      .describe('The request X-Correlation-Id (yours, or one we generated)'),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .meta({ id: 'ErrorResponse' });

const DESCRIPTIONS: Readonly<Record<number, string>> = {
  400: 'Invalid request (VALIDATION_FAILED, IDEMPOTENCY_KEY_REQUIRED, IDEMPOTENCY_KEY_INVALID)',
  401: 'Missing or invalid service token (SERVICE_TOKEN_INVALID, SERVICE_TOKEN_EXPIRED)',
  403: 'INSUFFICIENT_SCOPE: the token lacks the scope this route needs (streaming:internal; streaming:admin for admin routes)',
  404: 'Not found',
  409: 'Conflict (IDEMPOTENCY_KEY_IN_USE comes with Retry-After)',
  422: 'IDEMPOTENCY_KEY_REUSED: the key was used for a different request',
  501: 'NOT_IMPLEMENTED: the endpoint is part of the contract but not built yet',
};

/**
 * Documents the error responses an operation can return, all with `ErrorResponse`. Pass
 * `{ status, description }` to list the operation's own error codes for a status.
 */
export function ApiErrorResponses(
  ...responses: (number | { status: number; description: string })[]
) {
  return applyDecorators(
    ...responses.map((response) => {
      const { status, description } =
        typeof response === 'number'
          ? {
              status: response,
              description: DESCRIPTIONS[response] ?? 'Error',
            }
          : response;
      return ApiResponse({
        status,
        description,
        standardSchema: errorResponseSchema,
      });
    }),
  );
}
