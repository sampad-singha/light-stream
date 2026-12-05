import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Webhook signatures (ADR 022 §1): `X-Streaming-Signature: v1=<hex>`, the HMAC-SHA256 of
 * `${timestamp}.${rawBody}` keyed with the secret's UTF-8 bytes. `timestamp` is
 * `X-Streaming-Timestamp`, in unix seconds, fresh on every attempt.
 *
 * `verifyWebhookSignature` is what Main does (docs/webhooks.md); the tests' fake Main uses it.
 */
export const SIGNATURE_SCHEME = 'v1';

export const WEBHOOK_HEADERS = {
  signature: 'x-streaming-signature',
  timestamp: 'x-streaming-timestamp',
  keyId: 'x-streaming-key-id',
  eventId: 'x-streaming-event-id',
  eventType: 'x-streaming-event-type',
  correlationId: 'x-correlation-id',
} as const;

/** How far the timestamp may be from the receiver's clock, either way. */
export const DEFAULT_TOLERANCE_SECONDS = 5 * 60;

export function signWebhook(input: {
  secret: string;
  timestamp: number;
  body: string;
}): string {
  const mac = createHmac('sha256', Buffer.from(input.secret, 'utf8'))
    .update(`${input.timestamp}.${input.body}`, 'utf8')
    .digest('hex');
  return `${SIGNATURE_SCHEME}=${mac}`;
}

export type VerifyResult =
  | { readonly ok: true; readonly keyId: string }
  | {
      readonly ok: false;
      readonly reason:
        | 'missing_header'
        | 'unknown_key'
        | 'bad_timestamp'
        | 'stale_timestamp'
        | 'bad_signature';
    };

/**
 * Checks a received webhook over its RAW body (before any JSON parsing). `secrets` maps key
 * ids to secrets: the receiver's current and previous ones during a rotation.
 */
export function verifyWebhookSignature(input: {
  secrets: Readonly<Record<string, string>>;
  keyId: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: string;
  nowSeconds: number;
  toleranceSeconds?: number;
}): VerifyResult {
  const { keyId, timestamp, signature } = input;
  if (!keyId || !timestamp || !signature) {
    return { ok: false, reason: 'missing_header' };
  }
  const secret = Object.hasOwn(input.secrets, keyId)
    ? input.secrets[keyId]
    : undefined;
  if (secret === undefined) return { ok: false, reason: 'unknown_key' };
  if (!/^\d{1,12}$/.test(timestamp)) {
    return { ok: false, reason: 'bad_timestamp' };
  }
  const drift = Math.abs(input.nowSeconds - Number(timestamp));
  if (drift > (input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS)) {
    return { ok: false, reason: 'stale_timestamp' };
  }
  const expected = Buffer.from(
    signWebhook({ secret, timestamp: Number(timestamp), body: input.rawBody }),
  );
  const received = Buffer.from(signature);
  const matches =
    received.length === expected.length && timingSafeEqual(received, expected);
  return matches ? { ok: true, keyId } : { ok: false, reason: 'bad_signature' };
}
