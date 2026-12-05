import { z } from 'zod';

const UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
};

const PATTERN = /^(\d+)\s*(ms|s|m|h|d)$/;

/**
 * Parses a duration such as `500ms`, `30s`, `10m`, `2h` or `14d` into milliseconds. The unit
 * is required: a bare number could mean milliseconds or seconds, so it is refused rather than
 * guessed. Returns `null` for anything else.
 */
export function parseDuration(value: string): number | null {
  const match = PATTERN.exec(value.trim());
  if (!match) return null;
  const ms = Number(match[1]) * UNITS[match[2]!]!;
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

/**
 * An env var holding a comma-separated list of durations (`10s,30s,1m`); parsed to
 * milliseconds, in order.
 */
export const durationList = z.string().transform((value, ctx) => {
  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const parsed = items.map(parseDuration);
  if (items.length === 0 || parsed.some((ms) => ms === null)) {
    ctx.addIssue({
      code: 'custom',
      message:
        'must be a comma-separated list of positive durations with a unit (e.g. 10s,30s,1m)',
    });
    return z.NEVER;
  }
  return parsed as number[];
});

/** An env var holding a positive duration with a unit (ms, s, m, h, d); parsed to milliseconds. */
export const duration = z.string().transform((value, ctx) => {
  const ms = parseDuration(value);
  if (ms === null) {
    ctx.addIssue({
      code: 'custom',
      message:
        'must be a positive whole number with a unit: ms, s, m, h or d (e.g. 30s, 2h)',
    });
    return z.NEVER;
  }
  return ms;
});
