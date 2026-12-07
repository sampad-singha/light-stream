import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../lib/database/prisma.service.js';
import {
  AssetAdminReadModel,
  EVENTS_SHOWN,
  REFERENCES_SHOWN,
  type AssetHistory,
  type AssetListFilter,
  type AssetSummary,
  type JobStepRecord,
} from '../application/ports/asset-admin.read-model.js';
import {
  assetStatusCodec,
  assetTypeCodec,
  jobStatusCodec,
  pipelineCodec,
} from './prisma-mappers.js';

/** Admin queries on PostgreSQL: assets, their jobs and tasks, references and outbox rows. */
@Injectable()
export class PrismaAssetAdminReadModel extends AssetAdminReadModel {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async list(filter: AssetListFilter): Promise<AssetSummary[]> {
    const rows = await this.prisma.asset.findMany({
      where: {
        ...(filter.status === undefined
          ? {}
          : { status: assetStatusCodec.toDb(filter.status) }),
        ...(filter.type === undefined
          ? {}
          : { type: assetTypeCodec.toDb(filter.type) }),
        ...(filter.errorCode === undefined
          ? {}
          : { errorCode: filter.errorCode }),
        ...(filter.beforeId === undefined
          ? {}
          : { id: { lt: filter.beforeId } }),
      },
      orderBy: { id: 'desc' },
      take: filter.limit,
      include: { _count: { select: { references: true } } },
    });
    return rows.map((row) => summary(row, row._count.references));
  }

  async history(
    assetId: string,
    jobs: { limit: number; beforeId?: string },
  ): Promise<AssetHistory | null> {
    const row = await this.prisma.asset.findUnique({
      where: { id: assetId },
      include: { _count: { select: { references: true } } },
    });
    if (!row) return null;

    const [jobRows, references, events, eventCount] = await Promise.all([
      this.prisma.processingJob.findMany({
        where: {
          assetId,
          ...(jobs.beforeId === undefined ? {} : { id: { lt: jobs.beforeId } }),
        },
        orderBy: { id: 'desc' },
        take: jobs.limit,
        include: { tasks: { orderBy: { createdAt: 'asc' } } },
      }),
      this.prisma.assetReference.findMany({
        where: { assetId },
        orderBy: [{ createdAt: 'asc' }, { refType: 'asc' }, { refId: 'asc' }],
        take: REFERENCES_SHOWN,
      }),
      this.prisma.outboxEvent.findMany({
        where: { assetId },
        orderBy: { id: 'desc' },
        take: EVENTS_SHOWN,
      }),
      this.prisma.outboxEvent.count({ where: { assetId } }),
    ]);

    return {
      asset: {
        ...summary(row, row._count.references),
        detectedContentType: row.detectedContentType,
        profileVersion: row.profileVersion,
        lastDetachedAt: row.lastDetachedAt,
      },
      jobs: jobRows.map((job) => ({
        id: job.id,
        pipeline: pipelineCodec.fromDb(job.pipeline),
        status: jobStatusCodec.fromDb(job.status),
        attempts: job.attempts,
        progress: job.progress,
        errorCode: job.errorCode,
        recoveryCount: job.recoveryCount,
        createdAt: job.createdAt,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        updatedAt: job.updatedAt,
        steps: steps(job.checkpoints),
        tasks: job.tasks.map((task) => ({
          id: task.id,
          kind: task.kind,
          name: task.name,
          status: jobStatusCodec.fromDb(task.status),
          attempts: task.attempts,
          progress: task.progress,
          errorCode: task.errorCode,
          waitingForDiskSince: task.waitingForDiskSince,
          startedAt: task.startedAt,
          finishedAt: task.finishedAt,
        })),
      })),
      references: references.map((r) => ({
        refType: r.refType,
        refId: r.refId,
        createdAt: r.createdAt,
      })),
      events: events.map((e) => ({
        id: e.id,
        eventType: e.eventType,
        assetVersion: e.assetVersion,
        status: e.status,
        attempts: e.attempts,
        occurredAt: e.occurredAt,
        nextAttemptAt: e.nextAttemptAt,
        sentAt: e.sentAt,
        deadAt: e.deadAt,
        lastStatusCode: e.lastStatusCode,
        lastError: e.lastError,
      })),
      eventCount,
    };
  }
}

function summary(
  row: {
    id: string;
    type: Parameters<typeof assetTypeCodec.fromDb>[0];
    status: Parameters<typeof assetStatusCodec.fromDb>[0];
    version: number;
    errorCode: string | null;
    statusChangedAt: Date;
    createdAt: Date;
    updatedAt: Date;
  },
  referenceCount: number,
): AssetSummary {
  return {
    id: row.id,
    type: assetTypeCodec.fromDb(row.type),
    status: assetStatusCodec.fromDb(row.status),
    version: row.version,
    errorCode: row.errorCode,
    referenceCount,
    statusChangedAt: row.statusChangedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Checkpoints as stored (JSON): `[{ step, startedAt?, completedAt }]`. */
function steps(value: unknown): JobStepRecord[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((c: unknown) => {
    if (typeof c !== 'object' || c === null) return [];
    const { step, startedAt, completedAt } = c as Record<string, unknown>;
    if (typeof step !== 'string' || typeof completedAt !== 'string') return [];
    return [
      {
        step,
        startedAt: typeof startedAt === 'string' ? new Date(startedAt) : null,
        completedAt: new Date(completedAt),
      },
    ];
  });
}
