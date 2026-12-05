import { Injectable } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { TransactionalPrisma } from '../../../lib/database/transactional-prisma.js';
import {
  DuplicateUploadRequestError,
  UploadSessionRepository,
} from '../application/ports/upload-session.repository.js';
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

  async findByIdempotencyKey(
    createdBy: string,
    idempotencyKey: string,
  ): Promise<UploadSession | null> {
    return toDomain(
      await this.prisma.db.uploadSession.findUnique({
        where: { createdBy_idempotencyKey: { createdBy, idempotencyKey } },
      }),
    );
  }

  async listOpenExpiredBefore(
    cutoff: Date,
    limit: number,
  ): Promise<UploadSession[]> {
    const rows = await this.prisma.db.uploadSession.findMany({
      where: { state: 'open', expiresAt: { lte: cutoff } },
      orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    return rows.map((row) => toDomain(row)!);
  }

  async listOpenSingleCreatedBetween(input: {
    createdAfter: Date;
    createdBefore: Date;
    limit: number;
  }): Promise<UploadSession[]> {
    const rows = await this.prisma.db.uploadSession.findMany({
      where: {
        state: 'open',
        mode: 'single',
        createdAt: { gte: input.createdAfter, lt: input.createdBefore },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: input.limit,
    });
    return rows.map((row) => toDomain(row)!);
  }

  async create(session: UploadSession): Promise<void> {
    const p = session.toProps();
    try {
      await this.prisma.db.uploadSession.create({
        data: {
          id: p.id,
          assetId: p.assetId,
          mode: uploadModeCodec.toDb(p.mode),
          state: sessionStateCodec.toDb(p.state),
          objectKey: p.objectKey,
          expectedSizeBytes: BigInt(p.expectedSizeBytes),
          expectedContentType: p.expectedContentType,
          fileName: p.fileName,
          partSizeBytes:
            p.partSizeBytes === null ? null : BigInt(p.partSizeBytes),
          partCount: p.partCount,
          storageUploadId: p.storageUploadId,
          createdBy: p.createdBy,
          idempotencyKey: p.idempotencyKey,
          expiresAt: p.expiresAt,
          completedAt: p.completedAt,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        },
      });
    } catch (error) {
      if (isIdempotencyKeyConflict(error)) {
        throw new DuplicateUploadRequestError(p.createdBy, p.idempotencyKey);
      }
      throw error;
    }
  }

  async recordStorageUploadId(
    sessionId: string,
    storageUploadId: string,
    at: Date,
  ): Promise<boolean> {
    const { count } = await this.prisma.db.uploadSession.updateMany({
      where: {
        id: sessionId,
        mode: 'multipart',
        state: 'open',
        storageUploadId: null,
      },
      data: { storageUploadId, updatedAt: at },
    });
    return count === 1;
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

/** A unique violation on (created_by, idempotency_key), however the driver reports it. */
function isIdempotencyKeyConflict(error: unknown): boolean {
  if (
    !(error instanceof Prisma.PrismaClientKnownRequestError) ||
    error.code !== 'P2002'
  ) {
    return false;
  }
  return /idempotency_?key/i.test(JSON.stringify(error.meta ?? {}));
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
    fileName: row.fileName,
    partSizeBytes:
      row.partSizeBytes === null ? null : Number(row.partSizeBytes),
    partCount: row.partCount,
    storageUploadId: row.storageUploadId,
    createdBy: row.createdBy,
    idempotencyKey: row.idempotencyKey,
    expiresAt: row.expiresAt,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}
