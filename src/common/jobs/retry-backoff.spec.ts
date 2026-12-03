import { retryDelayMs, type RetryBackoff } from './retry-backoff.js';

const policy: RetryBackoff = {
  baseMs: 30_000,
  maxMs: 30 * 60_000,
  jitter: 0.2,
};
const middle = () => 0.5;

describe('retryDelayMs', () => {
  it.each([
    [1, 30_000],
    [2, 60_000],
    [3, 120_000],
    [6, 960_000],
    [7, 1_800_000],
    [20, 1_800_000],
  ])('doubles from the base, capped: retry %i waits %i ms', (failed, ms) => {
    expect(retryDelayMs(failed, policy, middle)).toBe(ms);
  });

  it('varies each delay by up to ±20 %', () => {
    expect(retryDelayMs(2, policy, () => 0)).toBe(48_000);
    expect(retryDelayMs(2, policy, () => 0.999_999)).toBe(72_000);
  });

  it('never goes above the max, jitter included', () => {
    expect(retryDelayMs(10, policy, () => 0.999_999)).toBe(1_800_000);
    expect(retryDelayMs(10, policy, () => 0)).toBe(1_440_000);
  });

  it('stays within bounds for random jitter', () => {
    for (let i = 0; i < 1000; i++) {
      const delay = retryDelayMs(3, policy);
      expect(delay).toBeGreaterThanOrEqual(96_000);
      expect(delay).toBeLessThanOrEqual(144_000);
    }
  });

  it('has no jitter when it is 0', () => {
    expect(retryDelayMs(1, { ...policy, jitter: 0 }, () => 0)).toBe(30_000);
  });

  it('handles absurd attempt counts', () => {
    expect(retryDelayMs(10_000, policy, middle)).toBe(1_800_000);
  });
});
