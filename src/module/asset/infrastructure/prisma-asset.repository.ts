import { Injectable } from '@nestjs/common';
import { Clock } from '../../../common/clock/clock.js';
import { ConcurrencyConflictError } from '../../../common/errors/domain-error.js';
import { IdGenerator } from '../../../common/id/id-generator.js';
import { RequestContext } from '../../../common/request-context/request-context.js';
import { Tracing } from '../../../common/telemetry/tracing.port.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { TransactionalPrisma } from '../../../lib/database/transactional-prisma.js';
import { AssetRepository } from '../application/ports/asset.repository.js';
import { Asset, eventData, type AssetStatusChanged } from '../domain/asset.js';
import type { AssetStatus } from '../domain/asset-status.js';
import {
  assetStatusCodec,
  assetTypeCodec,
  jsonObject,
} from './prisma-mappers.js';

/**
 * The webhook envelope's `schemaVersion` (ADR 022). Bump it when `data` changes
 * incompatibly; adding a field is compatible.
 */
export const OUTBOX_SCHEMA_VERSION = 1;

type AssetRow = Prisma.AssetGetPayload<object>;

@Injectable()
export class PrismaAssetRepository extends AssetRepository {
  constructor(
    private readonly prisma: TransactionalPrisma,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly tracing: Tracing,
  ) {
    super();
  }

  async findById(id: string): Promise<Asset | null> {
    const row = await this.prisma.db.asset.findUnique({ where: { id } });
    return row ? toDomain(row) : null;
  }

  async lockById(id: string): Promise<Asset | null> {
    if (!this.prisma.inTransaction) {
      throw new Error('AssetRepository.lockById needs a transaction');
    }
    await this.prisma.db
      .$queryRaw`SELECT id FROM assets WHERE id = ${id} FOR UPDATE`;
    return this.findById(id);
  }

  async findStatus(id: string): Promise<AssetStatus | null> {
    const row = await this.prisma.db.asset.findUnique({
      where: { id },
      select: { status: true },
    });
    return row ? assetStatusCodec.fromDb(row.status) : null;
  }

  async recordDetach(id: string, at: Date): Promise<void> {
    await this.prisma.db.asset.updateMany({
      where: { id },
      data: { lastDetachedAt: at },
    });
  }

  async findCollectableIds(input: {
    settledBefore: Date;
    limit: number;
  }): Promise<string[]> {
    const rows = await this.prisma.db.$queryRaw<{ id: string }[]>`
      SELECT a.id FROM assets AS a
      WHERE NOT EXISTS (SELECT 1 FROM asset_references AS r WHERE r.asset_id = a.id)
        AND (
          (a.status IN ('ready', 'failed')
            AND a.status_changed_at < ${input.settledBefore}
            AND (a.last_detached_at IS NULL OR a.last_detached_at < ${input.settledBefore}))
          OR a.status = 'expired'
        )
      ORDER BY a.status_changed_at, a.id
      LIMIT ${input.limit}`;
    return rows.map((row) => row.id);
  }

  async findStatuses(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, AssetStatus>> {
    const statuses = new Map<string, AssetStatus>();
    for (let i = 0; i < ids.length; i += 1000) {
      const rows = await this.prisma.db.asset.findMany({
        where: { id: { in: ids.slice(i, i + 1000) } },
        select: { id: true, status: true },
      });
      for (const row of rows) {
        statuses.set(row.id, assetStatusCodec.fromDb(row.status));
      }
    }
    return statuses;
  }

  async findIdsInStatusSince(input: {
    status: AssetStatus;
    changedBefore: Date;
    limit: number;
  }): Promise<string[]> {
    const rows = await this.prisma.db.asset.findMany({
      where: {
        status: assetStatusCodec.toDb(input.status),
        statusChangedAt: { lt: input.changedBefore },
      },
      select: { id: true },
      orderBy: [{ statusChangedAt: 'asc' }, { id: 'asc' }],
      take: input.limit,
    });
    return rows.map((row) => row.id);
  }

  purgeTombstones(deletedBefore: Date, limit: number): Promise<number> {
    // Sessions and anything left go with the row (ON DELETE CASCADE); outbox rows stay.
    return this.prisma.db.$executeRaw`
      DELETE FROM assets WHERE id IN (
        SELECT id FROM assets
        WHERE status = 'deleted' AND status_changed_at < ${deletedBefore}
        ORDER BY status_changed_at
        LIMIT ${limit})`;
  }

  async findIdsInStatus(status: AssetStatus, limit: number): Promise<string[]> {
    const rows = await this.prisma.db.asset.findMany({
      where: { status: assetStatusCodec.toDb(status) },
      select: { id: true },
      orderBy: [{ statusChangedAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    return rows.map((row) => row.id);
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
          profileVersion: p.profileVersion,
          statusChangedAt: p.statusChangedAt,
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
          profileVersion: p.profileVersion,
          statusChangedAt: p.statusChangedAt,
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
    // The request that caused the change (an API call); none for the worker's own work.
    const correlationId = RequestContext.correlationId() ?? null;
    // The trace of the request or job making the change: the webhook continues it (ADR 026).
    const trace = this.tracing.currentCarrier();
    await this.prisma.db.outboxEvent.createMany({
      data: events.map((e) => ({
        id: this.ids.generate('evt'),
        eventType: e.eventType,
        schemaVersion: OUTBOX_SCHEMA_VERSION,
        assetId: e.assetId,
        assetVersion: e.assetVersion,
        payload: eventData(e) as Prisma.InputJsonObject,
        occurredAt: e.occurredAt,
        correlationId,
        traceParent: trace.traceparent ?? null,
        traceState: trace.tracestate ?? null,
        nextAttemptAt: e.occurredAt,
        deliveryStartedAt: e.occurredAt,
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
    profileVersion: row.profileVersion,
    statusChangedAt: row.statusChangedAt,
    lastDetachedAt: row.lastDetachedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}
