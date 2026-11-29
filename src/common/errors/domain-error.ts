/**
 * Base for errors raised by domain and application code. `code` is the stable `errorCode`
 * that the API error model (Task 4) and webhooks expose; never change an existing code.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;
  /** Machine-readable facts for the caller (limits, missing parts…); exposed as `details`. */
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Another writer changed the aggregate since it was loaded. Reload and retry. */
export class ConcurrencyConflictError extends DomainError {
  readonly code = 'CONCURRENCY_CONFLICT';

  constructor(
    readonly aggregate: string,
    readonly id: string,
    readonly expectedVersion: number,
  ) {
    super(
      `${aggregate} ${id} was modified concurrently (expected version ${expectedVersion})`,
    );
  }
}
