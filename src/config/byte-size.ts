import { z } from 'zod';

const UNITS: Readonly<Record<string, number>> = {
  B: 1,
  KiB: 1024,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
  TiB: 1024 ** 4,
};

const PATTERN = /^(\d+)\s*(B|KiB|MiB|GiB|TiB)?$/;

/**
 * Parses a size such as `64MiB`, `20GiB` or `1048576` (bytes). Only binary units are
 * accepted, so `MB` (which could mean 10⁶ or 2²⁰) is refused rather than guessed.
 * Returns `null` for anything else.
 */
export function parseByteSize(value: string): number | null {
  const match = PATTERN.exec(value.trim());
  if (!match) return null;
  const bytes = Number(match[1]) * UNITS[match[2] ?? 'B']!;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

/** An env var holding a positive size: bytes, or a whole number of KiB/MiB/GiB/TiB. */
export const byteSize = z.string().transform((value, ctx) => {
  const bytes = parseByteSize(value);
  if (bytes === null) {
    ctx.addIssue({
      code: 'custom',
      message:
        'must be a positive size in bytes or in KiB, MiB, GiB or TiB (e.g. 64MiB)',
    });
    return z.NEVER;
  }
  return bytes;
});
