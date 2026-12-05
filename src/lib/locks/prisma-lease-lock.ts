import { Injectable } from '@nestjs/common';
import { LockPort } from '../../common/locks/lock.port.js';
import { PrismaService } from '../database/prisma.service.js';

const MAX_RESULT_LENGTH = 2000;

/**
 * `LockPort` on a PostgreSQL table (`maintenance_leases`): each acquire, renew and release is
 * one conditional statement, using the database's clock. Not session advisory locks: Prisma's
 * pool gives no guarantee the unlock runs on the connection that locked.
 */
@Injectable()
export class PrismaLeaseLock extends LockPort {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async acquire(input: {
    name: string;
    owner: string;
    leaseMs: number;
    minGapMs: number;
  }): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ name: string }[]>`
      INSERT INTO maintenance_leases (name, owner, leased_until, last_started_at)
      VALUES (${input.name}, ${input.owner},
              now() + ${input.leaseMs}::int * interval '1 millisecond', now())
      ON CONFLICT (name) DO UPDATE
        SET owner = EXCLUDED.owner,
            leased_until = EXCLUDED.leased_until,
            last_started_at = EXCLUDED.last_started_at
        WHERE (maintenance_leases.leased_until IS NULL OR maintenance_leases.leased_until <= now())
          AND (maintenance_leases.last_started_at IS NULL
               OR maintenance_leases.last_started_at <= now() - ${input.minGapMs}::int * interval '1 millisecond')
      RETURNING name`;
    return rows.length === 1;
  }

  async renew(input: {
    name: string;
    owner: string;
    leaseMs: number;
  }): Promise<boolean> {
    const count = await this.prisma.$executeRaw`
      UPDATE maintenance_leases
      SET leased_until = now() + ${input.leaseMs}::int * interval '1 millisecond'
      WHERE name = ${input.name} AND owner = ${input.owner} AND leased_until > now()`;
    return count === 1;
  }

  async release(input: {
    name: string;
    owner: string;
    result: string;
  }): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE maintenance_leases
      SET leased_until = NULL, last_finished_at = now(),
          last_result = ${input.result.slice(0, MAX_RESULT_LENGTH)}
      WHERE name = ${input.name} AND owner = ${input.owner}`;
  }
}
