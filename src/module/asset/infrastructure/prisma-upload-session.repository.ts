import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import { TransactionalPrisma } from '../../../lib/database/transactional-prisma.js';
import { UploadSessionRepository } from '../application/ports/upload-session.repository.js';
import { UploadSession } from '../domain/upload-session.js';
import { sessionStateCodec, uploadModeCodec } from './prisma-mappers.js';

type UploadSessionRow = Prisma.UploadSessionGetPayload<object>;

@Injectable()
export class PrismaUploadSessionRepository extends UploadSessionRepository {
  constructor(private readonly prisma: TransactionalPrisma) {
    super();
  }

  async findById(id: string): Promise<UploadSession | null> {
    return toDomain(
      await this.prisma.db.uploadSession.findUnique({ where: { id } }),
    );
  }

  async findByAssetId(assetId: string): Promise<UploadSession | null> {
    return toDomain(
      await this.prisma.db.uploadSession.findUnique({ where: { assetId } }),
    );
  }

  async findByObjectKey(objectKey: string): Promise<UploadSession | null> {
    return toDomain(
      await this.prisma.db.uploadSession.findUnique({ where: { objectKey } }),
    );
  }

  async create(session: UploadSession): Promise<void> {
    const p = session.toProps();
    await this.prisma.db.uploadSession.create({
      data: {
        id: p.id,
        assetId: p.assetId,
        mode: uploadModeCodec.toDb(p.mode),
        state: sessionStateCodec.toDb(p.state),
        objectKey: p.objectKey,
        expectedSizeBytes: BigInt(p.expectedSizeBytes),
        expectedContentType: p.expectedContentType,
        expiresAt: p.expiresAt,
        completedAt: p.completedAt,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      },
    });
  }

  async save(session: UploadSession): Promise<void> {
    const p = session.toProps();
    await this.prisma.db.uploadSession.update({
      where: { id: p.id },
      data: {
        state: sessionStateCodec.toDb(p.state),
        expiresAt: p.expiresAt,
        completedAt: p.completedAt,
        updatedAt: p.updatedAt,
      },
    });
  }
}

function toDomain(row: UploadSessionRow | null): UploadSession | null {
  if (!row) return null;
  return UploadSession.restore({
    id: row.id,
    assetId: row.assetId,
    mode: uploadModeCodec.fromDb(row.mode),
    state: sessionStateCodec.fromDb(row.state),
    objectKey: row.objectKey,
    expectedSizeBytes: Number(row.expectedSizeBytes),
    expectedContentType: row.expectedContentType,
    expiresAt: row.expiresAt,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}
