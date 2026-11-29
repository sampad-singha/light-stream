import { generateServiceKeyPair } from '../../scripts/service-auth/keys.js';

export const TEST_CURRENT_KID = 'test-current';
export const TEST_PREVIOUS_KID = 'test-previous';

/**
 * Throwaway service-token keys for one test run: the public halves configure the app
 * (current and previous, for rotation), the private halves let tests sign as Main.
 * Generated in the Vitest config, so no key file is needed anywhere, CI included.
 */
export function createTestServiceAuthEnv(): Record<string, string> {
  const current = generateServiceKeyPair(TEST_CURRENT_KID);
  const previous = generateServiceKeyPair(TEST_PREVIOUS_KID);
  return {
    SERVICE_AUTH_CURRENT_KID: current.kid,
    SERVICE_AUTH_CURRENT_PUBLIC_KEY: current.publicKeyBase64,
    SERVICE_AUTH_PREVIOUS_KID: previous.kid,
    SERVICE_AUTH_PREVIOUS_PUBLIC_KEY: previous.publicKeyBase64,
    TEST_SERVICE_AUTH_CURRENT_PRIVATE_KEY: current.privateKeyPem,
    TEST_SERVICE_AUTH_PREVIOUS_PRIVATE_KEY: previous.privateKeyPem,
  };
}
