/**
 * Delivery token v1 verification (ADR 023 §1), on Web Crypto. Mirrors
 * Streaming's reference implementation (src/lib/delivery/delivery-token.ts); both are checked
 * against docs/delivery-token-vectors.json.
 */
export type DeliveryScope = 'play' | 'view' | 'download';

export interface DeliveryClaims {
  aid: string;
  scp: DeliveryScope;
  pv?: number;
  exp: number;
  kid: string;
  sid?: string;
}

export interface DeliveryRequest {
  scope: DeliveryScope;
  assetId: string;
  profileVersion?: number;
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
  { ok: true; claims: DeliveryClaims } | { ok: false; reason: VerifyFailure };

export interface VerifyOptions {
  /** Key id → HMAC key: the current key and, during a rotation, the previous one. */
  keys: ReadonlyMap<string, CryptoKey>;
  nowSeconds: number;
  clockSkewSeconds: number;
  maxLifetimeSeconds: number;
}

const VERSION = 'v1';
const SCOPES: readonly string[] = ['play', 'view', 'download'];
export const ASSET_ID = /^ast_[0-9A-HJKMNP-TV-Z]{26}$/;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_TOKEN_LENGTH = 1024;
const encoder = new TextEncoder();

/** Imports the configured secrets (UTF-8 bytes) as HMAC-SHA256 keys. */
export async function importKeys(
  secrets: Readonly<Record<string, string>>,
): Promise<Map<string, CryptoKey>> {
  const keys = new Map<string, CryptoKey>();
  for (const [kid, secret] of Object.entries(secrets)) {
    keys.set(
      kid,
      await crypto.subtle.importKey(
        'raw',
        encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['verify'],
      ),
    );
  }
  return keys;
}

export async function verifyToken(
  token: string,
  request: DeliveryRequest,
  options: VerifyOptions,
): Promise<VerifyResult> {
  const fail = (reason: VerifyFailure): VerifyResult => ({ ok: false, reason });
  if (token.length > MAX_TOKEN_LENGTH) return fail('malformed');
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== VERSION) return fail('malformed');
  const [, claimsPart, signaturePart] = parts as [string, string, string];
  if (!BASE64URL.test(claimsPart) || !BASE64URL.test(signaturePart)) {
    return fail('malformed');
  }

  let record: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
        fromBase64Url(claimsPart),
      ),
    );
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return fail('malformed');
    }
    record = parsed as Record<string, unknown>;
  } catch {
    return fail('malformed');
  }
  const kid = record.kid;
  if (typeof kid !== 'string' || !KEY_ID.test(kid)) return fail('malformed');
  const key = options.keys.get(kid);
  if (!key) return fail('unknown_key');

  let signature: Uint8Array<ArrayBuffer>;
  try {
    signature = fromBase64Url(signaturePart);
  } catch {
    return fail('malformed');
  }
  // crypto.subtle.verify compares in constant time.
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    signature,
    encoder.encode(`${VERSION}.${claimsPart}`),
  );
  if (!valid) return fail('bad_signature');

  const claims = parseClaims(record);
  if (!claims) return fail('malformed');
  if (options.nowSeconds > claims.exp + options.clockSkewSeconds) {
    return fail('expired');
  }
  if (
    claims.exp >
    options.nowSeconds + options.maxLifetimeSeconds + options.clockSkewSeconds
  ) {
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
  if (typeof scp !== 'string' || !SCOPES.includes(scp)) return null;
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

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
