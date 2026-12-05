import { Global, Module } from '@nestjs/common';
import { LockPort } from '../../common/locks/lock.port.js';
import { PrismaLeaseLock } from './prisma-lease-lock.js';

/** `LockPort` on the database's lease table (ADR 025). Imported by the worker. */
@Global()
@Module({
  providers: [
    PrismaLeaseLock,
    { provide: LockPort, useExisting: PrismaLeaseLock },
  ],
  exports: [LockPort],
})
export class LocksModule {}
