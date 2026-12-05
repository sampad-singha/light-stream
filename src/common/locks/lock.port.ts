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

  /** Gives the lease back, recording when the run finished and what it reported. */
  abstract release(input: {
    name: string;
    owner: string;
    result: string;
  }): Promise<void>;
}
