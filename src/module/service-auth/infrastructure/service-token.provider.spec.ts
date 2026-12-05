import { generateKeyPairSync } from 'node:crypto';
import type { ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AuthenticationRegistry } from '@nestjs/authentication';
import {
  serviceClaims,
  signToken,
} from '../../../../scripts/service-auth/jwt.js';
import { generateServiceKeyPair } from '../../../../scripts/service-auth/keys.js';
import { FakeClock } from '../../../../test/support/fake-clock.js';
import type { Env } from '../../../config/env.schema.js';
import {
  SERVICE_TOKEN_EXPIRED,
  SERVICE_TOKEN_INVALID,
  ServiceTokenProvider,
} from './service-token.provider.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const current = generateServiceKeyPair('k-current');
const previous = generateServiceKeyPair('k-previous');
const stranger = generateServiceKeyPair('k-current'); // same kid, key nobody configured

const env: Partial<Env> = {
  SERVICE_AUTH_ALGORITHM: 'EdDSA',
  SERVICE_AUTH_ISSUER: 'course-academy-main',
  SERVICE_AUTH_AUDIENCE: 'streaming-service',
  SERVICE_AUTH_SUBJECT: 'main-app',
  SERVICE_AUTH_TOKEN_MAX_LIFETIME_SECONDS: 300,
  SERVICE_AUTH_CLOCK_SKEW_SECONDS: 30,
  SERVICE_AUTH_CURRENT_KID: current.kid,
  SERVICE_AUTH_CURRENT_PUBLIC_KEY: current.publicKeyBase64,
  SERVICE_AUTH_PREVIOUS_KID: previous.kid,
  SERVICE_AUTH_PREVIOUS_PUBLIC_KEY: previous.publicKeyPem,
};

function createProvider() {
  const clock = new FakeClock(NOW);
  const config = {
    get: (key: keyof Env) => env[key],
  } as unknown as ConfigService<Env, true>;
  const registerProvider = vi.fn();
  const registry = { registerProvider } as unknown as AuthenticationRegistry;
  return {
    provider: new ServiceTokenProvider(config, clock, registry),
    clock,
    registerProvider,
  };
}

function requestWith(authorization?: string): ExecutionContext {
  const headers = authorization === undefined ? {} : { authorization };
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ headers }) }),
  } as unknown as ExecutionContext;
}

const secondsAgo = (s: number) => new Date(NOW.getTime() - s * 1000);
const bearer = (token: string) => `Bearer ${token}`;
const validToken = (overrides: Partial<Parameters<typeof signToken>[0]> = {}) =>
  signToken({
    key: current.privateKeyPem,
    kid: current.kid,
    claims: serviceClaims({ now: NOW }),
    ...overrides,
  });

describe('ServiceTokenProvider', () => {
  const { provider, registerProvider } = createProvider();
  const authenticate = (authorization?: string) =>
    provider.authenticate(requestWith(authorization));
  const rejected = (code: string, message?: RegExp) =>
    expect.objectContaining({
      code,
      status: 401,
      ...(message ? { message: expect.stringMatching(message) } : {}),
    });

  it('registers itself with the authentication chain', () => {
    expect(registerProvider).toHaveBeenCalledWith(provider);
  });

  it('accepts a token signed with the current key', async () => {
    const result = await authenticate(bearer(validToken()));

    expect(result).toEqual({
      user: {
        subject: 'main-app',
        keyId: 'k-current',
        scopes: ['streaming:internal'],
      },
      session: {
        keyId: 'k-current',
        issuedAt: NOW,
        expiresAt: new Date(NOW.getTime() + 300_000),
      },
    });
  });

  it('accepts the previous key during rotation', async () => {
    const token = validToken({
      key: previous.privateKeyPem,
      kid: previous.kid,
    });

    await expect(authenticate(bearer(token))).resolves.toMatchObject({
      user: { keyId: 'k-previous' },
    });
  });

  it.each([
    [
      'streaming:internal streaming:admin',
      ['streaming:internal', 'streaming:admin'],
    ],
    ['  streaming:admin  ', ['streaming:admin']],
    [null, []],
  ])(
    'reads the scope claim %j into the principal (checked later, per route)',
    async (scope, scopes) => {
      const token = validToken({ claims: serviceClaims({ now: NOW, scope }) });

      await expect(authenticate(bearer(token))).resolves.toMatchObject({
        user: { scopes },
      });
    },
  );

  it('leaves a request without credentials to the next provider (null)', async () => {
    await expect(authenticate(undefined)).resolves.toBeNull();
  });

  it.each(['Basic dXNlcjpwYXNz', 'Bearer', 'Bearer not-a-jwt', 'bearer a.b.c'])(
    'rejects the header "%s"',
    async (header) => {
      await expect(authenticate(header)).rejects.toEqual(
        rejected(SERVICE_TOKEN_INVALID),
      );
    },
  );

  describe('expiry and clock skew', () => {
    it('rejects an expired token as SERVICE_TOKEN_EXPIRED', async () => {
      const token = validToken({
        claims: serviceClaims({ now: secondsAgo(600) }),
      });

      await expect(authenticate(bearer(token))).rejects.toEqual(
        rejected(SERVICE_TOKEN_EXPIRED),
      );
    });

    it('accepts a token that expired less than the skew (30 s) ago', async () => {
      const token = validToken({
        claims: serviceClaims({ now: secondsAgo(320) }),
      });

      await expect(authenticate(bearer(token))).resolves.not.toBeNull();
    });

    it('rejects a token that expired just past the skew', async () => {
      const token = validToken({
        claims: serviceClaims({ now: secondsAgo(331) }),
      });

      await expect(authenticate(bearer(token))).rejects.toEqual(
        rejected(SERVICE_TOKEN_EXPIRED),
      );
    });

    it('accepts iat slightly in the future (within skew)', async () => {
      const token = validToken({
        claims: serviceClaims({ now: secondsAgo(-20) }),
      });

      await expect(authenticate(bearer(token))).resolves.not.toBeNull();
    });

    it('rejects iat further in the future than the skew', async () => {
      const token = validToken({
        claims: serviceClaims({ now: secondsAgo(-60) }),
      });

      await expect(authenticate(bearer(token))).rejects.toEqual(
        rejected(SERVICE_TOKEN_INVALID),
      );
    });
  });

  describe('claims', () => {
    it.each([
      ['audience', { audience: 'another-service' }],
      ['issuer', { issuer: 'someone-else' }],
    ])('rejects the wrong %s', async (_claim, options) => {
      const token = validToken({
        claims: serviceClaims({ now: NOW, ...options }),
      });

      await expect(authenticate(bearer(token))).rejects.toEqual(
        rejected(SERVICE_TOKEN_INVALID),
      );
    });

    it('rejects the wrong subject', async () => {
      const token = validToken({
        claims: serviceClaims({ now: NOW, subject: 'other-app' }),
      });

      await expect(authenticate(bearer(token))).rejects.toEqual(
        rejected(SERVICE_TOKEN_INVALID, /subject/),
      );
    });

    it('rejects a lifetime longer than 5 minutes', async () => {
      const token = validToken({
        claims: serviceClaims({ now: NOW, lifetimeSeconds: 301 }),
      });

      await expect(authenticate(bearer(token))).rejects.toEqual(
        rejected(SERVICE_TOKEN_INVALID, /lifetime/),
      );
    });

    it.each(['iat', 'exp', 'sub', 'iss', 'aud'])(
      'rejects a token without %s',
      async (claim) => {
        const claims = serviceClaims({ now: NOW });
        delete claims[claim];

        await expect(
          authenticate(bearer(validToken({ claims }))),
        ).rejects.toEqual(rejected(SERVICE_TOKEN_INVALID));
      },
    );
  });

  describe('algorithm and key', () => {
    it('rejects RS256, even with a known kid', async () => {
      const { privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
      });
      const token = signToken({
        key: privateKey,
        alg: 'RS256',
        kid: current.kid,
        claims: serviceClaims({ now: NOW }),
      });

      await expect(authenticate(bearer(token))).rejects.toEqual(
        rejected(SERVICE_TOKEN_INVALID, /Algorithm "RS256"/),
      );
    });

    it('rejects HS256 keyed with the public key (algorithm confusion)', async () => {
      const token = signToken({
        key: current.publicKeyPem,
        alg: 'HS256',
        kid: current.kid,
        claims: serviceClaims({ now: NOW }),
      });

      await expect(authenticate(bearer(token))).rejects.toEqual(
        rejected(SERVICE_TOKEN_INVALID, /Algorithm "HS256"/),
      );
    });

    it('rejects an unsigned token (alg "none")', async () => {
      const token = signToken({
        key: '',
        alg: 'none',
        kid: current.kid,
        claims: serviceClaims({ now: NOW }),
      });

      await expect(authenticate(bearer(token))).rejects.toEqual(
        rejected(SERVICE_TOKEN_INVALID, /Algorithm "none"/),
      );
    });

    it('rejects an unknown kid', async () => {
      const token = validToken({ kid: 'k-retired' });

      await expect(authenticate(bearer(token))).rejects.toEqual(
        rejected(SERVICE_TOKEN_INVALID, /Unknown key id/),
      );
    });

    it('rejects a token without kid', async () => {
      await expect(
        authenticate(bearer(validToken({ kid: null }))),
      ).rejects.toEqual(rejected(SERVICE_TOKEN_INVALID, /no kid/));
    });

    it('rejects a known kid signed with another key', async () => {
      const token = validToken({ key: stranger.privateKeyPem });

      await expect(authenticate(bearer(token))).rejects.toEqual(
        rejected(SERVICE_TOKEN_INVALID),
      );
    });

    it('rejects a tampered payload', async () => {
      const [header, , signature] = validToken().split('.');
      const forged = Buffer.from(
        JSON.stringify(serviceClaims({ now: NOW, lifetimeSeconds: 60 })),
      ).toString('base64url');

      await expect(
        authenticate(bearer(`${header}.${forged}.${signature}`)),
      ).rejects.toEqual(rejected(SERVICE_TOKEN_INVALID));
    });
  });
});
