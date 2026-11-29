import { createPublicKey, type KeyObject } from 'node:crypto';
import type { Env } from '../../../config/env.schema.js';

/**
 * Parses an Ed25519 public key given as PEM (SPKI, literal `\n` allowed) or as the
 * base64 body on one line. Refuses private keys: Streaming must never hold one.
 */
export function parseEd25519PublicKey(value: string, label: string): KeyObject {
  const text = value.trim().replace(/\\n/g, '\n');
  if (/PRIVATE KEY/.test(text)) {
    throw new Error(
      `${label} is a private key. Streaming holds public keys only.`,
    );
  }
  let key: KeyObject;
  try {
    key = text.startsWith('-----BEGIN')
      ? createPublicKey(text)
      : createPublicKey({
          key: Buffer.from(text, 'base64'),
          format: 'der',
          type: 'spki',
        });
  } catch (error) {
    throw new Error(
      `${label} is not a valid public key: ${(error as Error).message}`,
    );
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `${label} must be an Ed25519 key, got ${key.asymmetricKeyType ?? 'unknown'}`,
    );
  }
  return key;
}

/** The accepted verification keys by `kid`: the current one, and the previous during rotation. */
export function loadServicePublicKeys(
  env: Pick<
    Env,
    | 'SERVICE_AUTH_CURRENT_KID'
    | 'SERVICE_AUTH_CURRENT_PUBLIC_KEY'
    | 'SERVICE_AUTH_PREVIOUS_KID'
    | 'SERVICE_AUTH_PREVIOUS_PUBLIC_KEY'
  >,
): ReadonlyMap<string, KeyObject> {
  const keys = new Map<string, KeyObject>([
    [
      env.SERVICE_AUTH_CURRENT_KID,
      parseEd25519PublicKey(
        env.SERVICE_AUTH_CURRENT_PUBLIC_KEY,
        'SERVICE_AUTH_CURRENT_PUBLIC_KEY',
      ),
    ],
  ]);
  if (env.SERVICE_AUTH_PREVIOUS_KID && env.SERVICE_AUTH_PREVIOUS_PUBLIC_KEY) {
    keys.set(
      env.SERVICE_AUTH_PREVIOUS_KID,
      parseEd25519PublicKey(
        env.SERVICE_AUTH_PREVIOUS_PUBLIC_KEY,
        'SERVICE_AUTH_PREVIOUS_PUBLIC_KEY',
      ),
    );
  }
  return keys;
}
