import { generateKeyPairSync } from 'node:crypto';
import { generateServiceKeyPair } from '../../../../scripts/service-auth/keys.js';
import {
  loadServicePublicKeys,
  parseEd25519PublicKey,
} from './service-public-keys.js';

const pair = generateServiceKeyPair('k1');

describe('parseEd25519PublicKey', () => {
  it('accepts the base64 SPKI body on one line', () => {
    expect(
      parseEd25519PublicKey(pair.publicKeyBase64, 'K').asymmetricKeyType,
    ).toBe('ed25519');
  });

  it('accepts PEM, with real or escaped newlines', () => {
    expect(
      parseEd25519PublicKey(pair.publicKeyPem, 'K').asymmetricKeyType,
    ).toBe('ed25519');
    const escaped = pair.publicKeyPem.trim().replace(/\n/g, '\\n');
    expect(parseEd25519PublicKey(escaped, 'K').asymmetricKeyType).toBe(
      'ed25519',
    );
  });

  it('refuses a private key, even though its public half could be derived', () => {
    expect(() =>
      parseEd25519PublicKey(
        pair.privateKeyPem,
        'SERVICE_AUTH_CURRENT_PUBLIC_KEY',
      ),
    ).toThrow(/SERVICE_AUTH_CURRENT_PUBLIC_KEY is a private key/);
  });

  it('refuses a non-Ed25519 key', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .publicKey.export({ format: 'pem', type: 'spki' })
      .toString();

    expect(() => parseEd25519PublicKey(rsa, 'K')).toThrow(
      /must be an Ed25519 key, got rsa/,
    );
  });

  it('refuses garbage', () => {
    expect(() =>
      parseEd25519PublicKey(
        'bm90IGEga2V5IGF0IGFsbCwganVzdCB0ZXh0IGhlcmU=',
        'K',
      ),
    ).toThrow(/K is not a valid public key/);
  });
});

describe('loadServicePublicKeys', () => {
  const previous = generateServiceKeyPair('k0');

  it('loads the current key alone', () => {
    const keys = loadServicePublicKeys({
      SERVICE_AUTH_CURRENT_KID: 'k1',
      SERVICE_AUTH_CURRENT_PUBLIC_KEY: pair.publicKeyBase64,
    });

    expect([...keys.keys()]).toEqual(['k1']);
  });

  it('loads current and previous keys by kid', () => {
    const keys = loadServicePublicKeys({
      SERVICE_AUTH_CURRENT_KID: 'k1',
      SERVICE_AUTH_CURRENT_PUBLIC_KEY: pair.publicKeyBase64,
      SERVICE_AUTH_PREVIOUS_KID: 'k0',
      SERVICE_AUTH_PREVIOUS_PUBLIC_KEY: previous.publicKeyBase64,
    });

    expect([...keys.keys()]).toEqual(['k1', 'k0']);
  });
});
