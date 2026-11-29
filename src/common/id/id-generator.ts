/**
 * Prefixes for the service's public identifiers (README §3).
 * Add a prefix here when a task introduces a new kind of identifier.
 */
export const ID_PREFIXES = ['ast', 'upl', 'evt', 'job', 'out', 'req'] as const;
export type IdPrefix = (typeof ID_PREFIXES)[number];

/** Port: generates prefixed, time-sortable identifiers such as `ast_01JD...`. */
export abstract class IdGenerator {
  abstract generate(prefix: IdPrefix): string;
}
