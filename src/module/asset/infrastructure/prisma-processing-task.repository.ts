import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import { TransactionalPrisma } from '../../../lib/database/transactional-prisma.js';
import { ProcessingTaskRepository } from '../application/ports/processing-task.repository.js';
import { ProcessingTask } from '../domain/processing-task.js';
import { jobStatusCodec, jsonObject, taskKindCodec } from './prisma-mappers.js';

type TaskRow = Prisma.ProcessingTaskGetPayload<object>;

@Injectable()
export class PrismaProcessingTaskRepository extends ProcessingTaskRepository {
  constructor(private readonly prisma: TransactionalPrisma) {
    super();
  }

  async findById(id: string): Promise<ProcessingTask | null> {
    const row = await this.prisma.db.processingTask.findUnique({
      where: { id },
    });
    return row ? toDomain(row) : null;
  }

  async listByJob(processingJobId: string): Promise<ProcessingTask[]> {
    const rows = await this.prisma.db.processingTask.findMany({
      where: { processingJobId },
      orderBy: [{ createdAt: 'asc' }, { weight: 'desc' }, { id: 'asc' }],
    });
    return rows.map(toDomain);
  }

  async listByJobs(
    processingJobIds: readonly string[],
  ): Promise<ProcessingTask[]> {
    if (processingJobIds.length === 0) return [];
    const rows = await this.prisma.db.processingTask.findMany({
      where: { processingJobId: { in: [...processingJobIds] } },
      orderBy: [{ createdAt: 'asc' }, { weight: 'desc' }, { id: 'asc' }],
    });
    return rows.map(toDomain);
  }

  async addMany(tasks: readonly ProcessingTask[]): Promise<void> {
    if (tasks.length === 0) return;
    await this.prisma.db.processingTask.createMany({
      data: tasks.map((task) => {
        const p = task.toProps();
        return {
          id: p.id,
          processingJobId: p.processingJobId,
          kind: taskKindCodec.toDb(p.kind),
          name: p.name,
          weight: p.weight,
          spec: p.spec as Prisma.InputJsonObject,
          createdAt: p.createdAt,
          ...mutableFields(task),
        };
      }),
      skipDuplicates: true,
    });
  }

  async save(task: ProcessingTask): Promise<void> {
    await this.prisma.db.processingTask.update({
      where: { id: task.id },
      data: mutableFields(task),
    });
  }

  async recordProgress(
    taskId: string,
    processingJobId: string,
    progress: number,
  ): Promise<void> {
    const percent = Math.max(0, Math.min(100, Math.round(progress)));
    await this.prisma.db.$executeRaw`
      UPDATE processing_tasks SET progress = ${percent}, updated_at = now()
      WHERE id = ${taskId} AND status = 'running'`;
    await this.refreshJobProgress(processingJobId);
  }

  async refreshJobProgress(processingJobId: string): Promise<void> {
    // Renditions only (audio weighs 0); one statement reads every sibling's latest progress.
    await this.prisma.db.$executeRaw`
      UPDATE processing_jobs AS j
      SET progress = t.progress, updated_at = now()
      FROM (
        SELECT ROUND(SUM(progress::numeric * weight) / NULLIF(SUM(weight), 0))::int AS progress
        FROM processing_tasks
        WHERE processing_job_id = ${processingJobId} AND weight > 0
      ) AS t
      WHERE j.id = ${processingJobId} AND t.progress IS NOT NULL`;
  }
}

function mutableFields(task: ProcessingTask) {
  const p = task.toProps();
  return {
    status: jobStatusCodec.toDb(p.status),
    attempts: p.attempts,
    progress: p.progress,
    result: (p.result ?? undefined) as Prisma.InputJsonObject | undefined,
    errorCode: p.errorCode,
    waitingForDiskSince: p.waitingForDiskSince,
    startedAt: p.startedAt,
    finishedAt: p.finishedAt,
    updatedAt: p.updatedAt,
  };
}

function toDomain(row: TaskRow): ProcessingTask {
  return ProcessingTask.restore({
    id: row.id,
    processingJobId: row.processingJobId,
    kind: taskKindCodec.fromDb(row.kind),
    name: row.name,
    status: jobStatusCodec.fromDb(row.status),
    attempts: row.attempts,
    progress: row.progress,
    weight: row.weight,
    spec: jsonObject(row.spec),
    result: row.result === null ? null : jsonObject(row.result),
    errorCode: row.errorCode,
    waitingForDiskSince: row.waitingForDiskSince,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}
