import { Global, Module } from '@nestjs/common';
import { Clock } from './clock/clock.js';
import { SystemClock } from './clock/system-clock.js';
import { IdGenerator } from './id/id-generator.js';
import { UlidIdGenerator } from './id/ulid-id-generator.js';

/** Cross-cutting ports every module may inject: `Clock` and `IdGenerator`. */
@Global()
@Module({
  providers: [
    { provide: Clock, useClass: SystemClock },
    { provide: IdGenerator, useClass: UlidIdGenerator },
  ],
  exports: [Clock, IdGenerator],
})
export class CoreModule {}
