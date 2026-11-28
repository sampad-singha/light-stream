import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { IdempotencyState as DbIdempotencyState } from '../../../generated/prisma/enums.js';
import { TransactionalPrisma } from '../../../lib/database/transactional-prisma.js';
import {
  IdempotencyRepository,
  type ClaimResult,
} from '../application/ports/idempotency.repository.js';
import type {
  IdempotencyRecord,
  IdempotencyState,
} from '../domain/idempotency-record.js';

type IdempotencyRow = Prisma.IdempotencyRecordGetPayload<object>;

const stateToDb: Record<IdempotencyState, DbIdempotencyState> = {
  in_progress: 'in_progress',
  completed: 'completed',
};
const stateFromDb: Record<DbIdempotencyState, IdempotencyState> = {
  in_progress: 'in_progress',
  completed: 'completed',
};

@Injectable()
export class PrismaIdempotencyRepository extends IdempotencyRepository {
  constructor(private readonly prisma: TransactionalPrisma) {
    super();
  }

  async claim(input: {
    scope: string;
    key: string;
    requestHash: string;
    at: Date;
    expiresAt: Date;
  }): Promise<ClaimResult> {
    const { count } = await this.prisma.db.idempotencyRecord.createMany({
      data: [
        {
          scope: input.scope,
          key: input.key,
          requestHash: input.requestHash,
          state: stateToDb.in_progress,
          createdAt: input.at,
          expiresAt: input.expiresAt,
        },
      ],
      skipDuplicates: true,
    });
    if (count === 1) return { claimed: true };

    const existing = await this.find(input.scope, input.key);
    if (!existing)
      throw new Error(
        `Idempotency record ${input.scope}/${input.key} vanished`,
      );
    return { claimed: false, existing };
  }

  async complete(
    scope: string,
    key: string,
    response: { status: number; body: unknown },
  ): Promise<void> {
    await this.prisma.db.idempotencyRecord.update({
      where: { scope_key: { scope, key } },
      data: {
        state: stateToDb.completed,
        responseStatus: response.status,
        responseBody: (response.body ?? null) as Prisma.InputJsonValue,
      },
    });
  }

  async find(scope: string, key: string): Promise<IdempotencyRecord | null> {
    const row = await this.prisma.db.idempotencyRecord.findUnique({
      where: { scope_key: { scope, key } },
    });
    return row ? toDomain(row) : null;
  }
}

function toDomain(row: IdempotencyRow): IdempotencyRecord {
  return {
    scope: row.scope,
    key: row.key,
    requestHash: row.requestHash,
    state: stateFromDb[row.state],
    responseStatus: row.responseStatus,
    responseBody: row.responseBody,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}
