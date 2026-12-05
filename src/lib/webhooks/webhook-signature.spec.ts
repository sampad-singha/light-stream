import { createHmac } from 'node:crypto';
import { signWebhook, verifyWebhookSignature } from './webhook-signature.js';

const secret = 'q0dJ3m6Wb0r5o7pQyB8xg1Vf2uN4kL9sT3hR6cE1aZw=';
const body = '{"eventId":"evt_1","eventType":"asset.uploaded"}';
const timestamp = 1_796_000_000;

describe('signWebhook', () => {
  it('is v1= the hex HMAC-SHA256 of "timestamp.body", keyed with the secret’s UTF-8 bytes', () => {
    const expected = createHmac('sha256', secret)
      .update(`${timestamp}.${body}`)
      .digest('hex');

    expect(signWebhook({ secret, timestamp, body })).toBe(`v1=${expected}`);
  });

  it('matches a fixed vector (for Main’s implementation)', () => {
    expect(
      signWebhook({ secret: 'test-secret', timestamp: 1700000000, body: '{}' }),
    ).toBe(
      `v1=${createHmac('sha256', 'test-secret').update('1700000000.{}').digest('hex')}`,
    );
    expect(
      signWebhook({ secret: 'test-secret', timestamp: 1700000000, body: '{}' }),
    ).toMatch(/^v1=[0-9a-f]{64}$/);
  });

  it('changes with the timestamp', () => {
    expect(signWebhook({ secret, timestamp, body })).not.toBe(
      signWebhook({ secret, timestamp: timestamp + 1, body }),
    );
  });
});

describe('verifyWebhookSignature', () => {
  const secrets = {
    'wh-new': secret,
    'wh-old': 'an-older-secret-still-accepted-for-24h',
  };
  const signed = (keyId: string, s = secret, ts = timestamp, b = body) => ({
    secrets,
    keyId,
    timestamp: String(ts),
    signature: signWebhook({ secret: s, timestamp: ts, body: b }),
    rawBody: body,
    nowSeconds: timestamp + 10,
  });

  it('accepts a valid signature with a known key id', () => {
    expect(verifyWebhookSignature(signed('wh-new'))).toEqual({
      ok: true,
      keyId: 'wh-new',
    });
  });

  it('accepts the previous key during a rotation', () => {
    expect(verifyWebhookSignature(signed('wh-old', secrets['wh-old'])).ok).toBe(
      true,
    );
  });

  it.each([
    ['an unknown key id', { keyId: 'wh-retired' }, 'unknown_key'],
    ['a missing signature', { signature: undefined }, 'missing_header'],
    ['a non-numeric timestamp', { timestamp: '12:00' }, 'bad_timestamp'],
    [
      'a timestamp over 5 minutes old',
      { nowSeconds: timestamp + 301 },
      'stale_timestamp',
    ],
    [
      'a timestamp over 5 minutes ahead',
      { nowSeconds: timestamp - 301 },
      'stale_timestamp',
    ],
    ['a modified body', { rawBody: `${body} ` }, 'bad_signature'],
    ['a signature made with another key', { keyId: 'wh-old' }, 'bad_signature'],
  ])('rejects %s', (_case, change, reason) => {
    expect(verifyWebhookSignature({ ...signed('wh-new'), ...change })).toEqual({
      ok: false,
      reason,
    });
  });

  it('accepts drift up to the tolerance', () => {
    expect(
      verifyWebhookSignature({
        ...signed('wh-new'),
        nowSeconds: timestamp + 300,
      }).ok,
    ).toBe(true);
  });

  it('does not treat inherited properties as key ids', () => {
    expect(
      verifyWebhookSignature({ ...signed('wh-new'), keyId: 'toString' }),
    ).toEqual({ ok: false, reason: 'unknown_key' });
  });
});
