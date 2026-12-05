import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  DELIVERY_SCOPES,
  type DeliveryScope,
} from '../../common/delivery/delivery-token-signer.port.js';

/**
 * Delivery token, version 1 (ADR 023 §1):
 *
 *   v1.{claimsPart}.{signaturePart}
 *   claimsPart    = base64url(UTF-8 JSON claims), no padding
 *   signaturePart = base64url(HMAC-SHA256(secret's UTF-8 bytes, ASCII "v1." + claimsPart))
 *
 * Claims: `aid`, `scp`, `pv` (play only), `exp` (unix seconds), `kid`, optional `sid`.
 * Signers write them in that order without whitespace, so their output matches the test
 * vectors (docs/delivery-token-vectors.json); verifiers never re-serialize, so any order
 * verifies. This is the reference implementation; the edge Worker implements the same spec.
 */
export const TOKEN_VERSION = 'v1';

export interface DeliveryClaims {
  readonly aid: string;
  readonly scp: DeliveryScope;
  readonly pv?: number;
  readonly exp: number;
  readonly kid: string;
  readonly sid?: string;
}

export const ASSET_ID = /^ast_[0-9A-HJKMNP-TV-Z]{26}$/;
export const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
export const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** Tokens longer than this are refused unread. */
export const MAX_TOKEN_LENGTH = 1024;

export function signDeliveryToken(
  claims: DeliveryClaims,
  secret: string,
): string {
  // Fixed order, no whitespace: reproducible output (the vectors depend on it).
  const ordered = {
    aid: claims.aid,
    scp: claims.scp,
    ...(claims.pv === undefined ? {} : { pv: claims.pv }),
    exp: claims.exp,
    kid: claims.kid,
    ...(claims.sid === undefined ? {} : { sid: claims.sid }),
  };
  const claimsPart = Buffer.from(JSON.stringify(ordered), 'utf8').toString(
    'base64url',
  );
  return `${TOKEN_VERSION}.${claimsPart}.${mac(secret, claimsPart).toString('base64url')}`;
}

export type VerifyFailure =
  | 'malformed'
  | 'unknown_key'
  | 'bad_signature'
  | 'expired'
  | 'lifetime_too_long'
  | 'wrong_scope'
  | 'wrong_asset'
  | 'wrong_version';

export type VerifyResult =
  | { readonly ok: true; readonly claims: DeliveryClaims }
  | { readonly ok: false; readonly reason: VerifyFailure };

/** What the request asks for, from its path. */
export interface DeliveryRequest {
  readonly scope: DeliveryScope;
  readonly assetId: string;
  /** The `v{n}` of a play path. */
  readonly profileVersion?: number;
}

export interface VerifyOptions {
  /** Key id → secret: the current key and, during a rotation, the previous one. */
  readonly keys: Readonly<Record<string, string>>;
  readonly nowSeconds: number;
  /** Accepted clock difference, both ways (default 60). */
  readonly clockSkewSeconds?: number;
  /** A token expiring further ahead than this is refused (default 24 h). */
  readonly maxLifetimeSeconds?: number;
}

/** The checks, in the spec's order: format, key, signature, claims, time, request. */
export function verifyDeliveryToken(
  token: string,
  request: DeliveryRequest,
  options: VerifyOptions,
): VerifyResult {
  const fail = (reason: VerifyFailure): VerifyResult => ({ ok: false, reason });
  if (token.length > MAX_TOKEN_LENGTH) return fail('malformed');
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION)
    return fail('malformed');
  const [, claimsPart, signaturePart] = parts as [string, string, string];
  if (!BASE64URL.test(claimsPart) || !BASE64URL.test(signaturePart)) {
    return fail('malformed');
  }

  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(claimsPart, 'base64url').toString('utf8'));
  } catch {
    return fail('malformed');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return fail('malformed');
  }
  const record = raw as Record<string, unknown>;
  const kid = record.kid;
  if (typeof kid !== 'string' || !KEY_ID.test(kid)) return fail('malformed');
  const secret = Object.hasOwn(options.keys, kid)
    ? options.keys[kid]
    : undefined;
  if (secret === undefined) return fail('unknown_key');

  const expected = mac(secret, claimsPart);
  const received = Buffer.from(signaturePart, 'base64url');
  if (
    received.length !== expected.length ||
    !timingSafeEqual(received, expected)
  ) {
    return fail('bad_signature');
  }

  const claims = parseClaims(record);
  if (!claims) return fail('malformed');

  const skew = options.clockSkewSeconds ?? 60;
  const maxLifetime = options.maxLifetimeSeconds ?? 24 * 60 * 60;
  if (options.nowSeconds > claims.exp + skew) return fail('expired');
  if (claims.exp > options.nowSeconds + maxLifetime + skew) {
    return fail('lifetime_too_long');
  }
  if (claims.scp !== request.scope) return fail('wrong_scope');
  if (claims.aid !== request.assetId) return fail('wrong_asset');
  if (claims.scp === 'play' && claims.pv !== request.profileVersion) {
    return fail('wrong_version');
  }
  return { ok: true, claims };
}

function parseClaims(record: Record<string, unknown>): DeliveryClaims | null {
  const { aid, scp, pv, exp, kid, sid } = record;
  if (typeof aid !== 'string' || !ASSET_ID.test(aid)) return null;
  if (!DELIVERY_SCOPES.includes(scp as DeliveryScope)) return null;
  if (!Number.isSafeInteger(exp) || (exp as number) < 0) return null;
  if (scp === 'play' && !(Number.isSafeInteger(pv) && (pv as number) >= 1)) {
    return null;
  }
  if (sid !== undefined && (typeof sid !== 'string' || !SESSION_ID.test(sid))) {
    return null;
  }
  return {
    aid,
    scp: scp as DeliveryScope,
    ...(scp === 'play' ? { pv: pv as number } : {}),
    exp: exp as number,
    kid: kid as string,
    ...(sid === undefined ? {} : { sid: sid as string }),
  };
}

function mac(secret: string, claimsPart: string): Buffer {
  return createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`${TOKEN_VERSION}.${claimsPart}`, 'ascii')
    .digest();
}
