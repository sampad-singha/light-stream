/**
 * Service-to-service auth over real HTTP (ADR 014). The target is the OpenAPI route: it is
 * authenticated like every internal route and needs no database rows.
 */
import { generateKeyPairSync } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { signToken, serviceClaims } from '../scripts/service-auth/jwt.js';
import { generateServiceKeyPair } from '../scripts/service-auth/keys.js';
import { bearer, createApiApp, serviceToken } from './support/api-app.js';
import { TEST_CURRENT_KID } from './support/service-auth-env.js';

const ROUTE = '/internal/v1/openapi.json';
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

describe('service authentication', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    app = await createApiApp();
  });
  afterAll(() => app.close());

  const call = (authorization?: string) => {
    const req = request(app.getHttpServer()).get(ROUTE);
    return authorization === undefined
      ? req
      : req.set('Authorization', authorization);
  };

  async function expect401(
    authorization: string | undefined,
    errorCode: string,
  ) {
    const res = await call(authorization).expect(401);
    expect(res.headers['www-authenticate']).toBe(
      'Bearer realm="streaming-internal"',
    );
    expect(res.body).toEqual({
      errorCode,
      message: expect.any(String),
      correlationId: res.headers['x-correlation-id'],
    });
    return res;
  }

  it('accepts a token signed with the current key', async () => {
    const res = await call(bearer()).expect(200);

    expect(res.body.openapi).toMatch(/^3\./);
  });

  it('accepts a token signed with the previous key during rotation', async () => {
    await call(bearer(serviceToken({ key: 'previous' }))).expect(200);
  });

  it('rejects a request without a token', async () => {
    await expect401(undefined, 'MISSING_CREDENTIALS');
  });

  it('rejects an expired token', async () => {
    const res = await expect401(
      bearer(serviceToken({ now: minutesAgo(10) })),
      'SERVICE_TOKEN_EXPIRED',
    );
    expect(res.body.message).toBe('Token expired');
  });

  it('rejects the wrong audience', async () => {
    await expect401(
      bearer(serviceToken({ audience: 'billing-service' })),
      'SERVICE_TOKEN_INVALID',
    );
  });

  it('rejects the wrong issuer', async () => {
    await expect401(
      bearer(serviceToken({ issuer: 'evil-corp' })),
      'SERVICE_TOKEN_INVALID',
    );
  });

  it('rejects the wrong subject', async () => {
    await expect401(
      bearer(serviceToken({ subject: 'other-app' })),
      'SERVICE_TOKEN_INVALID',
    );
  });

  it('rejects a lifetime longer than 5 minutes', async () => {
    await expect401(
      bearer(serviceToken({ lifetimeSeconds: 3600 })),
      'SERVICE_TOKEN_INVALID',
    );
  });

  it.each([
    [
      'RS256',
      () =>
        signToken({
          key: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey,
          alg: 'RS256',
          kid: TEST_CURRENT_KID,
          claims: serviceClaims(),
        }),
    ],
    [
      'HS256 keyed with the public key',
      () =>
        signToken({
          key: process.env.SERVICE_AUTH_CURRENT_PUBLIC_KEY!,
          alg: 'HS256',
          kid: TEST_CURRENT_KID,
          claims: serviceClaims(),
        }),
    ],
    [
      'none',
      () =>
        signToken({
          key: '',
          alg: 'none',
          kid: TEST_CURRENT_KID,
          claims: serviceClaims(),
        }),
    ],
  ])('rejects the wrong algorithm: %s', async (_alg, token) => {
    const res = await expect401(bearer(token()), 'SERVICE_TOKEN_INVALID');
    expect(res.body.message).toMatch(/^Algorithm ".+" is not accepted$/);
  });

  it('rejects an unknown kid', async () => {
    const outsider = generateServiceKeyPair('test-retired');
    const token = signToken({
      key: outsider.privateKeyPem,
      kid: outsider.kid,
      claims: serviceClaims(),
    });

    const res = await expect401(bearer(token), 'SERVICE_TOKEN_INVALID');
    expect(res.body.message).toBe('Unknown key id');
  });

  it('rejects a known kid signed with a key nobody configured', async () => {
    const forger = generateServiceKeyPair(TEST_CURRENT_KID);
    const token = signToken({
      key: forger.privateKeyPem,
      kid: TEST_CURRENT_KID,
      claims: serviceClaims(),
    });

    await expect401(bearer(token), 'SERVICE_TOKEN_INVALID');
  });

  it('keeps the health probes public', async () => {
    await request(app.getHttpServer())
      .get('/health/live')
      .expect(200, { status: 'ok' });
  });

  it('protects every internal route, not only this one', async () => {
    await request(app.getHttpServer())
      .get('/internal/v1/assets/ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW')
      .expect(401);
    await request(app.getHttpServer())
      .post('/internal/v1/uploads')
      .send({})
      .expect(401);
  });
});
