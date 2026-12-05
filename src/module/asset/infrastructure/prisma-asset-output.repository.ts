import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import { TransactionalPrisma } from '../../../lib/database/transactional-prisma.js';
import { AssetOutputRepository } from '../application/ports/asset-output.repository.js';
import type { AssetOutput } from '../domain/asset-output.js';
import { jsonObject, outputKindCodec } from './prisma-mappers.js';

@Injectable()
export class PrismaAssetOutputRepository extends AssetOutputRepository {
  constructor(private readonly prisma: TransactionalPrisma) {
    super();
  }

  async addMany(outputs: readonly AssetOutput[]): Promise<void> {
    if (outputs.length === 0) return;
    await this.prisma.db.assetOutput.createMany({
      data: outputs.map((o) => ({
        id: o.id,
        assetId: o.assetId,
        kind: outputKindCodec.toDb(o.kind),
        objectKey: o.objectKey,
        profileVersion: o.profileVersion,
        metadata: o.metadata as Prisma.InputJsonObject,
        createdAt: o.createdAt,
      })),
      // A retried step re-adds the same object keys; keep the first record.
      skipDuplicates: true,
    });
  }

  async deleteByAsset(assetId: string): Promise<number> {
    const { count } = await this.prisma.db.assetOutput.deleteMany({
      where: { assetId },
    });
    return count;
  }

  async listByAsset(assetId: string): Promise<AssetOutput[]> {
    return this.listByAssets([assetId]);
  }

  async listByAssets(assetIds: readonly string[]): Promise<AssetOutput[]> {
    if (assetIds.length === 0) return [];
    const rows = await this.prisma.db.assetOutput.findMany({
      where: { assetId: { in: [...assetIds] } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => ({
      id: row.id,
      assetId: row.assetId,
      kind: outputKindCodec.fromDb(row.kind),
      objectKey: row.objectKey,
      profileVersion: row.profileVersion,
      metadata: jsonObject(row.metadata),
      createdAt: row.createdAt,
    }));
  }
}
