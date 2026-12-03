import { Injectable } from '@nestjs/common';
import { Clock } from '../../../common/clock/clock.js';
import { ConcurrencyConflictError } from '../../../common/errors/domain-error.js';
import { IdGenerator } from '../../../common/id/id-generator.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { TransactionalPrisma } from '../../../lib/database/transactional-prisma.js';
import { AssetRepository } from '../application/ports/asset.repository.js';
import { Asset, type AssetStatusChanged } from '../domain/asset.js';
import {
  assetStatusCodec,
  assetTypeCodec,
  jsonObject,
} from './prisma-mappers.js';

/** Version of the outbox payload shape. Bump it when the payload changes incompatibly. */
export const OUTBOX_SCHEMA_VERSION = 1;

type AssetRow = Prisma.AssetGetPayload<object>;

@Injectable()
export class PrismaAssetRepository extends AssetRepository {
  constructor(
    private readonly prisma: TransactionalPrisma,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {
    super();
  }

  async findById(id: string): Promise<Asset | null> {
    const row = await this.prisma.db.asset.findUnique({ where: { id } });
    return row ? toDomain(row) : null;
  }

  async findManyByIds(ids: readonly string[]): Promise<Asset[]> {
    if (ids.length === 0) return [];
    const rows = await this.prisma.db.asset.findMany({
      where: { id: { in: [...ids] } },
    });
    return rows.map(toDomain);
  }

  async create(asset: Asset): Promise<void> {
    if (!asset.isNew)
      throw new Error(`Asset ${asset.id} is already persisted; use save()`);
    const p = asset.toProps();
    await this.prisma.run(async () => {
      await this.prisma.db.asset.create({
        data: {
          id: p.id,
          type: assetTypeCodec.toDb(p.type),
          status: assetStatusCodec.toDb(p.status),
          version: p.version,
          metadata: p.metadata as Prisma.InputJsonObject,
          detectedContentType: p.detectedContentType,
          errorCode: p.errorCode,
          attached: p.attached,
          profileVersion: p.profileVersion,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        },
      });
      await this.writeOutbox(asset.pendingEvents);
    });
    asset.markPersisted();
  }

  async save(asset: Asset): Promise<void> {
    if (asset.isNew)
      throw new Error(`Asset ${asset.id} is not persisted yet; use create()`);
    const p = asset.toProps();
    await this.prisma.run(async () => {
      // Optimistic concurrency: only update the row if nobody else changed it since load.
      const { count } = await this.prisma.db.asset.updateMany({
        where: { id: p.id, version: asset.persistedVersion },
        data: {
          status: assetStatusCodec.toDb(p.status),
          version: p.version,
          metadata: p.metadata as Prisma.InputJsonObject,
          detectedContentType: p.detectedContentType,
          errorCode: p.errorCode,
          attached: p.attached,
          profileVersion: p.profileVersion,
          updatedAt: p.updatedAt,
        },
      });
      if (count !== 1)
        throw new ConcurrencyConflictError(
          'Asset',
          p.id,
          asset.persistedVersion,
        );
      await this.writeOutbox(asset.pendingEvents);
    });
    asset.markPersisted();
  }

  private async writeOutbox(
    events: readonly AssetStatusChanged[],
  ): Promise<void> {
    if (events.length === 0) return;
    const now = this.clock.now();
    await this.prisma.db.outboxEvent.createMany({
      data: events.map((e) => ({
        id: this.ids.generate('evt'),
        eventType: e.eventType,
        schemaVersion: OUTBOX_SCHEMA_VERSION,
        assetId: e.assetId,
        assetVersion: e.assetVersion,
        payload: {
          assetType: e.assetType,
          from: e.from,
          status: e.to,
          errorCode: e.errorCode,
        },
        occurredAt: e.occurredAt,
        nextAttemptAt: e.occurredAt,
        createdAt: now,
      })),
    });
  }
}

function toDomain(row: AssetRow): Asset {
  return Asset.restore({
    id: row.id,
    type: assetTypeCodec.fromDb(row.type),
    status: assetStatusCodec.fromDb(row.status),
    version: row.version,
    metadata: jsonObject(row.metadata),
    detectedContentType: row.detectedContentType,
    errorCode: row.errorCode,
    attached: row.attached,
    profileVersion: row.profileVersion,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}
