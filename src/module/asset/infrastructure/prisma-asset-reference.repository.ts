import { Injectable } from '@nestjs/common';
import { TransactionalPrisma } from '../../../lib/database/transactional-prisma.js';
import { AssetReferenceRepository } from '../application/ports/asset-reference.repository.js';
import type { AssetReference } from '../domain/asset-reference.js';

@Injectable()
export class PrismaAssetReferenceRepository extends AssetReferenceRepository {
  constructor(private readonly prisma: TransactionalPrisma) {
    super();
  }

  async add(reference: AssetReference): Promise<boolean> {
    const { count } = await this.prisma.db.assetReference.createMany({
      data: [{ ...reference }],
      skipDuplicates: true,
    });
    return count === 1;
  }

  async remove(input: {
    assetId: string;
    refType: string;
    refId: string;
  }): Promise<boolean> {
    const { count } = await this.prisma.db.assetReference.deleteMany({
      where: input,
    });
    return count === 1;
  }

  count(assetId: string): Promise<number> {
    return this.prisma.db.assetReference.count({ where: { assetId } });
  }

  async countByAssets(
    assetIds: readonly string[],
  ): Promise<ReadonlyMap<string, number>> {
    if (assetIds.length === 0) return new Map();
    const rows = await this.prisma.db.assetReference.groupBy({
      by: ['assetId'],
      where: { assetId: { in: [...assetIds] } },
      _count: { _all: true },
    });
    return new Map(rows.map((row) => [row.assetId, row._count._all]));
  }

  async deleteByAsset(assetId: string): Promise<number> {
    const { count } = await this.prisma.db.assetReference.deleteMany({
      where: { assetId },
    });
    return count;
  }
}
