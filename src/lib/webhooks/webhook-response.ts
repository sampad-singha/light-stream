import type { PublishResult } from '../../common/events/event-publisher.port.js';

/** Main will never accept the event: no retry (ADR 022 §2). */
const REJECTED = new Set([400, 410, 422]);
/** Likely a wrong URL or keys on our side or Main's: retried, and alerted on in a run. */
const REFUSED = new Set([401, 403, 404]);
/** The only statuses whose `Retry-After` is honoured. */
const RETRY_AFTER = new Set([429, 503]);

/** What a response means for delivery. */
export function classifyWebhookResponse(input: {
  status: number;
  retryAfter: string | null;
  now: Date;
}): PublishResult {
  const { status } = input;
  if (status >= 200 && status < 300) {
    return { outcome: 'delivered', statusCode: status };
  }
  if (REJECTED.has(status)) {
    return {
      outcome: 'rejected',
      statusCode: status,
      reason: `Main rejected the event (HTTP ${status})`,
    };
  }
  const retryAfterMs = RETRY_AFTER.has(status)
    ? parseRetryAfter(input.retryAfter, input.now)
    : undefined;
  return {
    outcome: 'failed',
    statusCode: status,
    reason:
      status >= 300 && status < 400
        ? `HTTP ${status}: redirects are not followed`
        : `HTTP ${status}`,
    endpointRefused: REFUSED.has(status),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}

/**
 * `Retry-After` (RFC 9110 §10.2.3) in milliseconds from `now`: delay-seconds or an
 * HTTP-date. A date in the past is 0; anything unparseable is ignored (`undefined`).
 */
export function parseRetryAfter(
  value: string | null,
  now: Date,
): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return Number.isSafeInteger(ms) ? ms : undefined;
  }
  const at = Date.parse(trimmed);
  if (Number.isNaN(at) || !/[A-Za-z]/.test(trimmed)) return undefined;
  return Math.max(0, at - now.getTime());
}
