import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildDeliveryTokenVectors } from '../../../scripts/delivery/token-vectors.js';
import {
  signDeliveryToken,
  verifyDeliveryToken,
  type DeliveryClaims,
  type DeliveryRequest,
} from './delivery-token.js';

type Vectors = ReturnType<typeof buildDeliveryTokenVectors>;
const vectors = JSON.parse(
  readFileSync(
    join(process.cwd(), 'docs', 'delivery-token-vectors.json'),
    'utf8',
  ),
) as Vectors;

describe('delivery token v1 (shared test vectors)', () => {
  it('the vectors file is up to date (npm run delivery:vectors)', () => {
    expect(vectors).toEqual(
      JSON.parse(JSON.stringify(buildDeliveryTokenVectors())),
    );
  });

  it.each(vectors.signing.map((v) => [v.name, v] as const))(
    'signs "%s" exactly as the vector',
    (_name, vector) => {
      const secret =
        vectors.keys.signers[vector.key as keyof Vectors['keys']['signers']]
          .secret;
      expect(signDeliveryToken(vector.claims as DeliveryClaims, secret)).toBe(
        vector.token,
      );
    },
  );

  it.each(vectors.verification.map((v) => [v.name, v] as const))(
    'verifies "%s" as the vector says',
    (_name, vector) => {
      expect(
        verifyDeliveryToken(vector.token, vector.request as DeliveryRequest, {
          keys: vectors.keys.verifier,
          nowSeconds: vector.now,
          clockSkewSeconds: vectors.clockSkewSeconds,
          maxLifetimeSeconds: vectors.maxLifetimeSeconds,
        }),
      ).toEqual(vector.expected);
    },
  );

  it('covers the required failure kinds', () => {
    const reasons = new Set(
      vectors.verification.flatMap((v) =>
        v.expected.ok ? [] : [v.expected.reason],
      ),
    );
    expect([...reasons].sort()).toEqual(
      [
        'bad_signature',
        'expired',
        'lifetime_too_long',
        'malformed',
        'unknown_key',
        'wrong_asset',
        'wrong_scope',
        'wrong_version',
      ].sort(),
    );
  });
});

describe('verifyDeliveryToken', () => {
  const keys = { k1: 'a-secret-of-some-length-0123456789' };
  const aid = 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW';
  const now = 1_800_000_000;

  it('refuses an overlong token before reading it', () => {
    expect(
      verifyDeliveryToken(
        `v1.${'a'.repeat(1100)}.b`,
        { scope: 'view', assetId: aid },
        { keys, nowSeconds: now },
      ),
    ).toEqual({ ok: false, reason: 'malformed' });
  });

  it('ignores pv on a view token', () => {
    const token = signDeliveryToken(
      { aid, scp: 'view', pv: 3, exp: now + 60, kid: 'k1' },
      keys.k1,
    );
    expect(
      verifyDeliveryToken(
        token,
        { scope: 'view', assetId: aid },
        {
          keys,
          nowSeconds: now,
        },
      ),
    ).toEqual({
      ok: true,
      claims: { aid, scp: 'view', exp: now + 60, kid: 'k1' },
    });
  });

  it('does not treat inherited properties as key ids', () => {
    const token = signDeliveryToken(
      { aid, scp: 'view', exp: now + 60, kid: 'constructor' },
      'x',
    );
    expect(
      verifyDeliveryToken(
        token,
        { scope: 'view', assetId: aid },
        {
          keys,
          nowSeconds: now,
        },
      ),
    ).toEqual({ ok: false, reason: 'unknown_key' });
  });
});
