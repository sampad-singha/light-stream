import { Injectable } from '@nestjs/common';
import { monotonicFactory, type ULIDFactory } from 'ulid';
import { Clock } from '../clock/clock.js';
import { IdGenerator, type IdPrefix } from './id-generator.js';

/**
 * `{prefix}_{ULID}`. ULIDs are 26 Crockford base32 characters whose first 10 encode the
 * millisecond timestamp, so IDs sort by creation time. The monotonic factory keeps IDs
 * generated within the same millisecond strictly increasing.
 */
@Injectable()
export class UlidIdGenerator extends IdGenerator {
  private readonly ulid: ULIDFactory = monotonicFactory();

  constructor(private readonly clock: Clock) {
    super();
  }

  generate(prefix: IdPrefix): string {
    return `${prefix}_${this.ulid(this.clock.now().getTime())}`;
  }
}
