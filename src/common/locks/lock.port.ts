/** A lease as stored: who holds it, and what its job last did. */
export interface LeaseState {
  readonly name: string;
  readonly owner: string | null;
  /** Held now (by the store's clock): `leasedUntil` is in the future. */
  readonly held: boolean;
  readonly leasedUntil: Date | null;
  readonly lastStartedAt: Date | null;
  readonly lastFinishedAt: Date | null;
  /** The last run that finished without error. */
  readonly lastSucceededAt: Date | null;
  readonly lastResult: string | null;
}

/**
 * Port: leases that let one instance among many run a scheduled job (ADR 025). A lease expires
 * on its own, so a crashed holder blocks nobody for longer than its lease. Times are the
 * lock store's, which every instance shares.
 */
export abstract class LockPort {
  /**
   * Takes the lease named `name` for `leaseMs` if it is free or expired AND the job last
   * started at least `minGapMs` ago (so N instances' timers run it once per interval, not N
   * times). Returns whether this owner holds it now.
   */
  abstract acquire(input: {
    name: string;
    owner: string;
    leaseMs: number;
    minGapMs: number;
  }): Promise<boolean>;

  /** Extends a held lease. `false`: it expired and may be someone else's now. */
  abstract renew(input: {
    name: string;
    owner: string;
    leaseMs: number;
  }): Promise<boolean>;

  /**
   * Gives the lease back, recording when the run finished, what it reported and, when it
   * succeeded, when it last succeeded.
   */
  abstract release(input: {
    name: string;
    owner: string;
    result: string;
    succeeded: boolean;
  }): Promise<void>;

  /** Every lease row (jobs that never ran have none). For the admin view and the gauges. */
  abstract inspect(): Promise<LeaseState[]>;
}
