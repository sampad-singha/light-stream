/**
 * When a failed webhook is tried again, and when it is given up (ADR 022 §6): delays from
 * the schedule (the last one repeats), each varied by the jitter, never shorter than Main's
 * `Retry-After`. No attempt starts after the delivery window: the event is dead instead.
 */
export interface RetryPolicy {
  /** Delay before retry 1, 2, …; the last repeats. Default 10 s, 30 s, 1 min … 1 h. */
  readonly scheduleMs: readonly number[];
  /** Fraction each delay varies either way (0.2 = ±20 %). */
  readonly jitter: number;
  /** How long after `deliveryStartedAt` attempts may still start. Default 24 h. */
  readonly windowMs: number;
}

/** The delay before the retry that follows `attempts` failed attempts (1 or more). */
export function retryDelayMs(
  attempts: number,
  policy: RetryPolicy,
  random: () => number = Math.random,
): number {
  const { scheduleMs } = policy;
  const index = Math.min(Math.max(attempts, 1), scheduleMs.length) - 1;
  const base = scheduleMs[index]!;
  const spread = base * policy.jitter;
  return Math.max(0, Math.round(base - spread + random() * 2 * spread));
}

export type AfterFailure =
  | { readonly kind: 'retry'; readonly nextAttemptAt: Date }
  | { readonly kind: 'dead'; readonly reason: string };

export function afterFailure(input: {
  /** Failed attempts so far, the one that just failed included. */
  attempts: number;
  now: Date;
  deliveryStartedAt: Date;
  retryAfterMs?: number;
  policy: RetryPolicy;
  random?: () => number;
}): AfterFailure {
  const delay = Math.max(
    retryDelayMs(input.attempts, input.policy, input.random),
    input.retryAfterMs ?? 0,
  );
  const next = input.now.getTime() + delay;
  const deadline = input.deliveryStartedAt.getTime() + input.policy.windowMs;
  if (next > deadline) {
    return {
      kind: 'dead',
      reason: `Not delivered within ${formatMs(input.policy.windowMs)} (${input.attempts} attempts)`,
    };
  }
  return { kind: 'retry', nextAttemptAt: new Date(next) };
}

function formatMs(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} h`;
  if (ms % 60_000 === 0) return `${ms / 60_000} min`;
  return `${ms / 1000} s`;
}
