import { describe, expect, it } from 'vitest';
import { parseRoute } from '../../shared/src/routes.js';
import { importKeys, verifyToken, type DeliveryRequest } from '../../shared/src/token.js';
import { VECTORS } from './support/sign.js';

describe('delivery token v1: the shared vectors (docs/delivery-token-vectors.json)', () => {
  it.each(VECTORS.verification.map((v) => [v.name, v] as const))(
    'verifies "%s" as the vector says',
    async (_name, vector) => {
      const result = await verifyToken(
        vector.token,
        vector.request as DeliveryRequest,
        {
          keys: await importKeys(VECTORS.keys.verifier),
          nowSeconds: vector.now,
          clockSkewSeconds: VECTORS.clockSkewSeconds,
          maxLifetimeSeconds: VECTORS.maxLifetimeSeconds,
        },
      );
      expect(result).toEqual(vector.expected);
    },
  );

  it.each(VECTORS.signing.map((v) => [v.name, v] as const))(
    'accepts the signing vector "%s"',
    async (_name, vector) => {
      const claims = vector.claims as {
        aid: string;
        scp: 'play';
        pv?: number;
        exp: number;
      };
      const result = await verifyToken(
        vector.token,
        { scope: claims.scp, assetId: claims.aid, profileVersion: claims.pv },
        {
          keys: await importKeys(VECTORS.keys.verifier),
          nowSeconds: claims.exp - 60,
          clockSkewSeconds: 60,
          maxLifetimeSeconds: 86_400,
        },
      );
      expect(result).toEqual({ ok: true, claims: vector.claims });
    },
  );
});

describe('routes: the shared vectors', () => {
  it.each(VECTORS.routes.map((r) => [r.path, r] as const))(
    '%s',
    (_path, vector) => {
      const route = parseRoute(vector.path);
      if (vector.expected === null) {
        expect(route).toBeNull();
        return;
      }
      expect(route).toMatchObject(vector.expected);
      expect(route?.token).toBe('TOKEN');
    },
  );
});
