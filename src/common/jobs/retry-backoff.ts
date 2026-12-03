export interface RetryBackoff {
  /** Delay before the first retry. */
  baseMs: number;
  /** No delay is longer than this, jitter included. */
  maxMs: number;
  /** Fraction (0–1) each delay varies by, either way. */
  jitter: number;
}

/**
 * Delay before the next attempt after `failedAttempts` failures (1 for the first retry):
 * `base × 2^(failedAttempts-1)`, capped at `max`, then varied by ±jitter so retries of many
 * jobs that failed together (an outage) don't all land at once. Never above `max`.
 */
export function retryDelayMs(
  failedAttempts: number,
  backoff: RetryBackoff,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, failedAttempts - 1);
  const exponential = Math.min(
    backoff.maxMs,
    backoff.baseMs * 2 ** Math.min(exponent, 52),
  );
  const factor = 1 + backoff.jitter * (2 * random() - 1);
  return Math.max(0, Math.min(backoff.maxMs, Math.round(exponential * factor)));
}
