import { HttpException, HttpStatus } from '@nestjs/common';
import { DomainError } from '../errors/domain-error.js';
import { ApiError } from './api-error.js';

/** The one error body every endpoint answers with (README §7.1). */
export interface ErrorResponseBody {
  errorCode: string;
  message: string;
  correlationId: string;
  details?: Record<string, unknown>;
}

export interface ErrorResponse {
  status: number;
  body: ErrorResponseBody;
}

/** HTTP status for domain and port errors, by their stable code. Unlisted: 422. */
const DOMAIN_STATUS: Readonly<Record<string, number>> = {
  ASSET_NOT_FOUND: HttpStatus.NOT_FOUND,
  // References and deletion (ADR 024).
  ASSET_ATTACHED: HttpStatus.CONFLICT,
  ASSET_DELETED: HttpStatus.CONFLICT,
  ASSET_NOT_FAILED: HttpStatus.CONFLICT,
  UPLOAD_NOT_FOUND: HttpStatus.NOT_FOUND,
  OBJECT_NOT_FOUND: HttpStatus.NOT_FOUND,
  INVALID_STATE_TRANSITION: HttpStatus.CONFLICT,
  // Delivery (ADR 023). NOT_DELIVERABLE uses the default 422.
  ASSET_NOT_READY: HttpStatus.CONFLICT,
  DELIVERY_NOT_CONFIGURED: HttpStatus.SERVICE_UNAVAILABLE,
  EDGE_DENY_LIST_NOT_CONFIGURED: HttpStatus.SERVICE_UNAVAILABLE,
  CONCURRENCY_CONFLICT: HttpStatus.CONFLICT,
  MULTIPART_UPLOAD_NOT_FOUND: HttpStatus.CONFLICT,
  // Upload sessions (ADR 016). The 422s (UPLOAD_TOO_LARGE, CONTENT_TYPE_NOT_ALLOWED,
  // UPLOAD_SIZE_MISMATCH, IDEMPOTENCY_KEY_REUSED) use the default below.
  UPLOAD_EXPIRED: HttpStatus.CONFLICT,
  UPLOAD_NOT_OPEN: HttpStatus.CONFLICT,
  UPLOAD_MODE_MISMATCH: HttpStatus.CONFLICT,
  INCOMPLETE_UPLOAD: HttpStatus.CONFLICT,
  INVALID_PART_NUMBER: HttpStatus.BAD_REQUEST,
  INVALID_OBJECT_KEY: HttpStatus.BAD_REQUEST,
  INVALID_STORAGE_REQUEST: HttpStatus.BAD_REQUEST,
  // Admin maintenance (ADR 026).
  MAINTENANCE_JOB_NOT_FOUND: HttpStatus.NOT_FOUND,
  MAINTENANCE_JOB_RUNNING: HttpStatus.CONFLICT,
  DRY_RUN_NOT_SUPPORTED: HttpStatus.BAD_REQUEST,
  // Raised only by a bug in our own code, never by a caller's input.
  MISSING_ERROR_CODE: HttpStatus.INTERNAL_SERVER_ERROR,
};

/** Codes for framework and third-party HttpExceptions that carry none. */
const STATUS_CODES: Readonly<Record<number, string>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  422: 'UNPROCESSABLE_ENTITY',
  429: 'RATE_LIMITED',
  501: 'NOT_IMPLEMENTED',
  503: 'SERVICE_UNAVAILABLE',
};

/**
 * Maps anything thrown while handling a request to `{ status, body }`. Shared by the
 * global filter, so every error (validation, auth, idempotency, domain, bug) has one shape.
 */
export function toErrorResponse(
  exception: unknown,
  correlationId: string,
): ErrorResponse {
  if (exception instanceof ApiError) {
    return {
      status: exception.getStatus(),
      body: {
        errorCode: exception.errorCode,
        message: exception.message,
        correlationId,
        ...(exception.details ? { details: exception.details } : {}),
      },
    };
  }

  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const raw = exception.getResponse();
    const payload =
      typeof raw === 'object' && raw !== null
        ? (raw as Record<string, unknown>)
        : {};
    const code = payload.errorCode ?? payload.code;
    const message =
      typeof raw === 'string'
        ? raw
        : messageOf(payload.message, exception.message);
    return {
      status,
      body: {
        errorCode:
          typeof code === 'string' && code
            ? code.toUpperCase()
            : (STATUS_CODES[status] ?? `HTTP_${status}`),
        message,
        correlationId,
        ...(isRecord(payload.details) ? { details: payload.details } : {}),
      },
    };
  }

  if (exception instanceof DomainError) {
    const error = toApiError(exception);
    return error
      ? toErrorResponse(error, correlationId)
      : internalError(correlationId);
  }

  return internalError(correlationId);
}

/** The HTTP status for a domain error code. Unlisted codes are 422. */
export function domainErrorStatus(code: string): number {
  return DOMAIN_STATUS[code] ?? HttpStatus.UNPROCESSABLE_ENTITY;
}

/**
 * A domain error as the `ApiError` it is rendered as, or `null` when it maps to a 5xx
 * (a bug, never the caller's input, so its message isn't exposed). 503 is the exception:
 * "not configured here" is an operational state, and its message names no internals.
 */
export function toApiError(error: DomainError): ApiError | null {
  const status = domainErrorStatus(error.code);
  if (status >= 500 && status !== HttpStatus.SERVICE_UNAVAILABLE) return null;
  return new ApiError(
    status,
    error.code,
    error.message,
    isRecord(error.details) ? { ...error.details } : undefined,
  );
}

function internalError(correlationId: string): ErrorResponse {
  // Never leak internals: the details go to the log, not the caller.
  return {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    body: {
      errorCode: 'INTERNAL_ERROR',
      message: 'Internal server error',
      correlationId,
    },
  };
}

/** A string, or a list of strings (Nest's validation style), or the exception's own message. */
function messageOf(value: unknown, fallback: string): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
    return value.join('; ');
  }
  return fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
