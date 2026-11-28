import { Clock } from '../clock/clock.js';
import { UlidIdGenerator } from './ulid-id-generator.js';

class FixedClock extends Clock {
  constructor(public time: Date) {
    super();
  }
  now(): Date {
    return this.time;
  }
}

describe('UlidIdGenerator', () => {
  it('produces {prefix}_{26-char Crockford ULID}', () => {
    const ids = new UlidIdGenerator(new FixedClock(new Date()));

    expect(ids.generate('ast')).toMatch(/^ast_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(ids.generate('upl')).toMatch(/^upl_/);
    expect(ids.generate('evt')).toMatch(/^evt_/);
  });

  it('sorts by the clock time', () => {
    const clock = new FixedClock(new Date('2026-01-01T00:00:00Z'));
    const ids = new UlidIdGenerator(clock);

    const earlier = ids.generate('ast');
    clock.time = new Date('2026-01-01T00:00:01Z');
    const later = ids.generate('ast');

    expect(earlier < later).toBe(true);
  });

  it('stays strictly increasing within the same millisecond', () => {
    const ids = new UlidIdGenerator(
      new FixedClock(new Date('2026-01-01T00:00:00Z')),
    );

    const generated = Array.from({ length: 1000 }, () => ids.generate('evt'));

    expect(new Set(generated).size).toBe(1000);
    expect([...generated].sort()).toEqual(generated);
  });
});
