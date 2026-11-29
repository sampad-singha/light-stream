import { Clock } from '../../src/common/clock/clock.js';

/** A `Clock` that only moves when told to. */
export class FakeClock extends Clock {
  constructor(private current: Date = new Date('2026-06-01T12:00:00.000Z')) {
    super();
  }

  now(): Date {
    return new Date(this.current);
  }

  set(date: Date): void {
    this.current = new Date(date);
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}
