import { generateKeyPairSync } from 'node:crypto';

export interface ServiceKeyPair {
  kid: string;
  /** SPKI DER, base64, one line: the value for SERVICE_AUTH_*_PUBLIC_KEY. */
  publicKeyBase64: string;
  publicKeyPem: string;
  /** PKCS#8 PEM. Main's secret: never in Streaming's config, never in git. */
  privateKeyPem: string;
}

/** A fresh Ed25519 keypair for service tokens (local dev and tests). */
export function generateServiceKeyPair(kid: string): ServiceKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    kid,
    publicKeyBase64: publicKey
      .export({ format: 'der', type: 'spki' })
      .toString('base64'),
    publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    privateKeyPem: privateKey
      .export({ format: 'pem', type: 'pkcs8' })
      .toString(),
  };
}
