import {
  createHmac,
  createPrivateKey,
  sign,
  type KeyObject,
} from 'node:crypto';

/**
 * Minimal compact-JWS signer for service tokens, as Main would produce them. Also signs the
 * wrong things on purpose (other algorithms, `none`, no `kid`) for the rejection tests.
 */
export interface SignTokenOptions {
  /** Ed25519 or RSA private key (PEM or KeyObject), or the HMAC secret for HS256. */
  key: KeyObject | string;
  alg?: 'EdDSA' | 'RS256' | 'HS256' | 'none';
  /** `kid` header; `null` leaves it out. */
  kid: string | null;
  claims: Record<string, unknown>;
}

const b64url = (data: Buffer | string) =>
  Buffer.from(data).toString('base64url');

export function signToken({
  key,
  alg = 'EdDSA',
  kid,
  claims,
}: SignTokenOptions): string {
  const header = { alg, typ: 'JWT', ...(kid === null ? {} : { kid }) };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  let signature: Buffer;
  if (alg === 'none') signature = Buffer.alloc(0);
  else if (alg === 'HS256') {
    signature = createHmac('sha256', key as string)
      .update(input)
      .digest();
  } else {
    signature = sign(
      alg === 'EdDSA' ? null : 'sha256',
      Buffer.from(input),
      typeof key === 'string' ? createPrivateKey(key) : key,
    );
  }
  return `${input}.${b64url(signature)}`;
}

export interface ServiceClaimsOptions {
  now?: Date;
  lifetimeSeconds?: number;
  issuer?: string;
  audience?: string;
  subject?: string;
  /** The `scope` claim, space-separated (ADR 022 §7); `null` leaves it out. */
  scope?: string | null;
}

/**
 * The claims Main signs (ADRs 014, 022): iss, aud, sub, iat, exp and scope; lifetime
 * 5 minutes and scope `streaming:internal` by default.
 */
export function serviceClaims({
  now = new Date(),
  lifetimeSeconds = 300,
  issuer = 'course-academy-main',
  audience = 'streaming-service',
  subject = 'main-app',
  scope = 'streaming:internal',
}: ServiceClaimsOptions = {}): Record<string, unknown> {
  const iat = Math.floor(now.getTime() / 1000);
  return {
    iss: issuer,
    aud: audience,
    sub: subject,
    iat,
    exp: iat + lifetimeSeconds,
    ...(scope === null ? {} : { scope }),
  };
}
