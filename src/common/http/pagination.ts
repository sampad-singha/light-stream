import { z } from 'zod';

/**
 * Keyset pagination for admin lists (ADR 026 §6): newest first, `limit` per page, and
 * `cursor` = the `nextCursor` of the previous page (the last item's id). Stable while rows
 * are added: a page never repeats or skips an item.
 */
export function limitQuerySchema(defaultLimit: number, max: number) {
  return z.coerce
    .number()
    .int()
    .min(1)
    .max(max)
    .default(defaultLimit)
    .describe(`Items per page (1-${max}, default ${defaultLimit})`);
}

/** The cursor is an id of the listed kind; anything else is a 400, not an empty page. */
export function cursorQuerySchema(pattern: RegExp, kind: string) {
  return z
    .string()
    .regex(pattern, `must be a ${kind} id (the previous page's nextCursor)`)
    .optional()
    .describe("The previous page's nextCursor");
}

/** `nextCursor` for a page of `limit` items: the last id, or `null` on the last page. */
export function nextCursor<T extends { id: string }>(
  items: readonly T[],
  limit: number,
): string | null {
  return items.length === limit ? (items.at(-1)?.id ?? null) : null;
}

export const nextCursorSchema = z
  .string()
  .nullable()
  .describe('Pass it as `cursor` for the next page; null on the last page');
