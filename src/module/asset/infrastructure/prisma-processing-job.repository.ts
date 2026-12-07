import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import { TransactionalPrisma } from '../../../lib/database/transactional-prisma.js';
import { ProcessingJobRepository } from '../application/ports/processing-job.repository.js';
import { ProcessingJob, type Checkpoint } from '../domain/processing-job.js';
import { jobStatusCodec, pipelineCodec } from './prisma-mappers.js';

type ProcessingJobRow = Prisma.ProcessingJobGetPayload<object>;

@Injectable()
export class PrismaProcessingJobRepository extends ProcessingJobRepository {
  constructor(private readonly prisma: TransactionalPrisma) {
    super();
  }

  async findById(id: string): Promise<ProcessingJob | null> {
    const row = await this.prisma.db.processingJob.findUnique({
      where: { id },
    });
    return row ? toDomain(row) : null;
  }

  async listByAsset(assetId: string): Promise<ProcessingJob[]> {
    const rows = await this.prisma.db.processingJob.findMany({
      where: { assetId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toDomain);
  }

  async countRunningWork(assetId: string): Promise<number> {
    const [jobs, tasks] = await Promise.all([
      this.prisma.db.processingJob.count({
        where: { assetId, status: 'running' },
      }),
      this.prisma.db.processingTask.count({
        where: { status: 'running', processingJob: { assetId } },
      }),
    ]);
    return jobs + tasks;
  }

  async deleteByAsset(assetId: string): Promise<number> {
    // Tasks go with their job (ON DELETE CASCADE).
    const { count } = await this.prisma.db.processingJob.deleteMany({
      where: { assetId },
    });
    return count;
  }

  async create(job: ProcessingJob): Promise<void> {
    const p = job.toProps();
    await this.prisma.db.processingJob.create({
      data: {
        id: p.id,
        assetId: p.assetId,
        pipeline: pipelineCodec.toDb(p.pipeline),
        ...mutableFields(job),
        createdAt: p.createdAt,
      },
    });
  }

  async save(job: ProcessingJob): Promise<void> {
    await this.prisma.db.processingJob.update({
      where: { id: job.id },
      data: mutableFields(job),
    });
  }
}

function mutableFields(job: ProcessingJob) {
  const p = job.toProps();
  return {
    status: jobStatusCodec.toDb(p.status),
    attempts: p.attempts,
    checkpoints: p.checkpoints.map((c) => ({
      step: c.step,
      ...(c.startedAt ? { startedAt: c.startedAt.toISOString() } : {}),
      completedAt: c.completedAt.toISOString(),
    })),
    progress: p.progress,
    errorCode: p.errorCode,
    recoveryCount: p.recoveryCount,
    startedAt: p.startedAt,
    finishedAt: p.finishedAt,
    updatedAt: p.updatedAt,
  };
}

function toCheckpoints(value: unknown): Checkpoint[] {
  if (!Array.isArray(value)) return [];
  return value.map(
    (c: { step: string; startedAt?: string; completedAt: string }) => ({
      step: c.step,
      ...(typeof c.startedAt === 'string'
        ? { startedAt: new Date(c.startedAt) }
        : {}),
      completedAt: new Date(c.completedAt),
    }),
  );
}

function toDomain(row: ProcessingJobRow): ProcessingJob {
  return ProcessingJob.restore({
    id: row.id,
    assetId: row.assetId,
    pipeline: pipelineCodec.fromDb(row.pipeline),
    status: jobStatusCodec.fromDb(row.status),
    attempts: row.attempts,
    checkpoints: toCheckpoints(row.checkpoints),
    progress: row.progress,
    errorCode: row.errorCode,
    recoveryCount: row.recoveryCount,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}
