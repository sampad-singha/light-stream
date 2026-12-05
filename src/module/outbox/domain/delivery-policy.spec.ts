import {
  afterFailure,
  retryDelayMs,
  type RetryPolicy,
} from './delivery-policy.js';

const S = 1000;
const MIN = 60 * S;
const H = 60 * MIN;
const policy: RetryPolicy = {
  scheduleMs: [10 * S, 30 * S, MIN, 5 * MIN, 15 * MIN, 30 * MIN, H],
  jitter: 0.2,
  windowMs: 24 * H,
};
const middle = () => 0.5;

describe('retryDelayMs', () => {
  it.each([
    [1, 10 * S],
    [2, 30 * S],
    [3, MIN],
    [4, 5 * MIN],
    [5, 15 * MIN],
    [6, 30 * MIN],
    [7, H],
    [8, H],
    [30, H],
  ])('waits the schedule after %i failed attempts', (attempts, delay) => {
    expect(retryDelayMs(attempts, policy, middle)).toBe(delay);
  });

  it('varies each delay by the jitter, either way', () => {
    expect(retryDelayMs(1, policy, () => 0)).toBe(8 * S);
    expect(retryDelayMs(1, policy, () => 0.999_999)).toBe(12 * S);
  });

  it('has no spread without jitter', () => {
    expect(retryDelayMs(2, { ...policy, jitter: 0 }, () => 0.9)).toBe(30 * S);
  });
});

describe('afterFailure', () => {
  const start = new Date('2026-12-05T00:00:00.000Z');
  const at = (ms: number) => new Date(start.getTime() + ms);

  it('schedules the next attempt', () => {
    expect(
      afterFailure({
        attempts: 1,
        now: at(0),
        deliveryStartedAt: start,
        policy,
        random: middle,
      }),
    ).toEqual({ kind: 'retry', nextAttemptAt: at(10 * S) });
  });

  it('never retries sooner than Retry-After', () => {
    expect(
      afterFailure({
        attempts: 1,
        now: at(0),
        deliveryStartedAt: start,
        retryAfterMs: 2 * MIN,
        policy,
        random: middle,
      }),
    ).toEqual({ kind: 'retry', nextAttemptAt: at(2 * MIN) });
  });

  it('keeps the schedule when Retry-After is shorter', () => {
    expect(
      afterFailure({
        attempts: 3,
        now: at(0),
        deliveryStartedAt: start,
        retryAfterMs: 1 * S,
        policy,
        random: middle,
      }),
    ).toEqual({ kind: 'retry', nextAttemptAt: at(MIN) });
  });

  it('is dead when the next attempt would start after the window', () => {
    const result = afterFailure({
      attempts: 25,
      now: at(23.5 * H),
      deliveryStartedAt: start,
      policy,
      random: middle,
    });

    expect(result).toEqual({
      kind: 'dead',
      reason: 'Not delivered within 24 h (25 attempts)',
    });
  });

  it('still retries when the attempt fits the window exactly', () => {
    expect(
      afterFailure({
        attempts: 25,
        now: at(23 * H),
        deliveryStartedAt: start,
        policy,
        random: middle,
      }),
    ).toEqual({ kind: 'retry', nextAttemptAt: at(24 * H) });
  });

  it('is dead when Retry-After points past the window', () => {
    expect(
      afterFailure({
        attempts: 1,
        now: at(0),
        deliveryStartedAt: start,
        retryAfterMs: 25 * H,
        policy,
        random: middle,
      }).kind,
    ).toBe('dead');
  });
});
