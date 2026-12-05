import {
  classifyWebhookResponse,
  parseRetryAfter,
} from './webhook-response.js';

const now = new Date('2026-12-05T12:00:00.000Z');
const classify = (status: number, retryAfter: string | null = null) =>
  classifyWebhookResponse({ status, retryAfter, now });

describe('classifyWebhookResponse', () => {
  it.each([200, 201, 202, 204, 299])('%i is delivered', (status) => {
    expect(classify(status)).toEqual({
      outcome: 'delivered',
      statusCode: status,
    });
  });

  it.each([400, 410, 422])('%i is rejected: dead at once', (status) => {
    expect(classify(status)).toMatchObject({
      outcome: 'rejected',
      statusCode: status,
    });
  });

  it.each([401, 403, 404])(
    '%i is retried, flagged as a likely misconfiguration',
    (status) => {
      expect(classify(status)).toMatchObject({
        outcome: 'failed',
        statusCode: status,
        endpointRefused: true,
      });
    },
  );

  it.each([301, 302, 307, 308, 405, 409, 413, 429, 500, 502, 503, 504])(
    '%i is retried',
    (status) => {
      expect(classify(status)).toMatchObject({
        outcome: 'failed',
        statusCode: status,
        endpointRefused: false,
      });
    },
  );

  it('says a redirect was not followed', () => {
    expect(classify(302)).toMatchObject({
      reason: expect.stringMatching(/redirect/),
    });
  });

  it.each([429, 503])('honours Retry-After on %i', (status) => {
    expect(classify(status, '120')).toMatchObject({ retryAfterMs: 120_000 });
  });

  it.each([500, 502])('ignores Retry-After on %i', (status) => {
    expect(classify(status, '120')).not.toHaveProperty('retryAfterMs');
  });
});

describe('parseRetryAfter', () => {
  it.each([
    ['0', 0],
    ['5', 5_000],
    [' 30 ', 30_000],
    ['Sat, 05 Dec 2026 12:01:30 GMT', 90_000],
    ['Sat, 05 Dec 2026 11:00:00 GMT', 0],
  ])('reads %j as %i ms', (value, ms) => {
    expect(parseRetryAfter(value, now)).toBe(ms);
  });

  it.each([null, '', 'soon', '-5', '1.5', 'Monday 9am'])(
    'ignores %j',
    (value) => {
      expect(parseRetryAfter(value, now)).toBeUndefined();
    },
  );
});
