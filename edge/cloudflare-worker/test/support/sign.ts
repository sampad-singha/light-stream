import vectors from '../../../../docs/delivery-token-vectors.json';

/** The verifier's current key, from the shared vectors (test secret). */
export const CURRENT = vectors.keys.signers.current;
export const PREVIOUS = vectors.keys.signers.previous;
export const VECTORS = vectors;

const encoder = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Signs claims as Main or Streaming would (spec v1), for tests that need fresh tokens. */
export async function sign(
  claims: Record<string, unknown>,
  key: { kid: string; secret: string } = CURRENT,
): Promise<string> {
  const claimsPart = base64Url(
    encoder.encode(JSON.stringify({ ...claims, kid: key.kid })),
  );
  const hmac = await crypto.subtle.importKey(
    'raw',
    encoder.encode(key.secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign('HMAC', hmac, encoder.encode(`v1.${claimsPart}`)),
  );
  return `v1.${claimsPart}.${base64Url(signature)}`;
}
