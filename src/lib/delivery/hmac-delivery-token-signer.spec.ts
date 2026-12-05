import { verifyDeliveryToken } from './delivery-token.js';
import { HmacDeliveryTokenSigner } from './hmac-delivery-token-signer.js';

const key = { keyId: 'dk-1', secret: 'a-delivery-secret-of-32-bytes-or-more' };
const aid = 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW';
const at = new Date('2026-12-05T12:00:00.000Z');

describe('HmacDeliveryTokenSigner', () => {
  it('is disabled without a key', () => {
    expect(
      new HmacDeliveryTokenSigner({ keyId: undefined, secret: undefined })
        .enabled,
    ).toBe(false);
    expect(new HmacDeliveryTokenSigner(key).enabled).toBe(true);
  });

  it('signs a play token the verifier accepts, with exp in whole seconds', () => {
    const token = new HmacDeliveryTokenSigner(key).sign({
      assetId: aid,
      scope: 'play',
      profileVersion: 2,
      expiresAt: new Date(at.getTime() + 3_600_999),
      sessionId: 'sess_1',
    });

    expect(
      verifyDeliveryToken(
        token,
        { scope: 'play', assetId: aid, profileVersion: 2 },
        {
          keys: { [key.keyId]: key.secret },
          nowSeconds: at.getTime() / 1000,
        },
      ),
    ).toEqual({
      ok: true,
      claims: {
        aid,
        scp: 'play',
        pv: 2,
        exp: at.getTime() / 1000 + 3600,
        kid: 'dk-1',
        sid: 'sess_1',
      },
    });
  });

  it('leaves pv out of other scopes, and refuses a play token without one', () => {
    const signer = new HmacDeliveryTokenSigner(key);
    const token = signer.sign({
      assetId: aid,
      scope: 'download',
      profileVersion: 1,
      expiresAt: at,
    });
    const claims = JSON.parse(
      Buffer.from(token.split('.')[1]!, 'base64url').toString(),
    );

    expect(claims).toEqual({
      aid,
      scp: 'download',
      exp: at.getTime() / 1000,
      kid: 'dk-1',
    });
    expect(() =>
      signer.sign({ assetId: aid, scope: 'play', expiresAt: at }),
    ).toThrow();
  });

  it('refuses to sign without a key', () => {
    expect(() =>
      new HmacDeliveryTokenSigner({ keyId: undefined, secret: undefined }).sign(
        {
          assetId: aid,
          scope: 'view',
          expiresAt: at,
        },
      ),
    ).toThrow(/No delivery signing key/);
  });
});
