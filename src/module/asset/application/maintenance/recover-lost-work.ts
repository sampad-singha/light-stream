import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { IdGenerator } from '../../../../common/id/id-generator.js';
import { JobQueue } from '../../../../common/jobs/job-queue.port.js';
import { TransactionRunner } from '../../../../common/transaction/transaction-runner.js';
import { ProcessingJob } from '../../domain/processing-job.js';
import { ProcessingTask } from '../../domain/processing-task.js';
import { deleteAssetJob } from '../lifecycle/lifecycle-jobs.js';
import { AssetRepository } from '../ports/asset.repository.js';
import { ProcessingJobRepository } from '../ports/processing-job.repository.js';
import { ProcessingTaskRepository } from '../ports/processing-task.repository.js';
import { EnqueueProcessing } from '../processing/enqueue-processing.js';
import { STEPS } from '../processing/pipeline-step.js';
import { ProcessingMetrics } from '../processing/processing-metrics.js';
import { PIPELINE_QUEUES } from '../processing/processing-queues.js';
import { finalizeJobId } from '../processing/video/video-jobs.js';
import { AssetMaintenanceSettings } from './maintenance-settings.js';

export interface RecoveryReport {
  /** Processing jobs replaced by a new one and enqueued. */
  recovered: string[];
  /** Assets failed with PROCESSING_LOST (too many recoveries). */
  failed: string[];
  /** Deletions whose delete job was enqueued again. */
  redrivenDeletions: string[];
}

/** The job a lost one superseded fails with this (the asset doesn't). */
const JOB_LOST = 'JOB_LOST';
const PROCESSING_LOST = 'PROCESSING_LOST';

/**
 * The lost-work reconciler (ADR 025). It decides from the database, and asks the queue only
 * whether a job is still live there:
 *
 * - **queued:** the asset has been `queued` for 5 min and its processing job has no live queue
 *   job (gone after a Redis flush, or finished in Redis while the database says queued);
 * - **processing:** no progress for 15 min (30 for video) and nothing live in the queue for it
 *   (its job, a video's finalize job or unfinished renditions);
 * - **deleting:** `deleting` for 15 min with no live delete job: enqueued again.
 *
 * A lost processing job is replaced by a NEW `ProcessingJob` (a queue id that failed is still
 * held by Redis; ADR 018), which inherits its completed checkpoints and a video's finished
 * renditions, so the work resumes. After `maxRecoveries` (3) the asset fails with
 * PROCESSING_LOST instead; an admin can retry it.
 */
@Injectable()
export class RecoverLostWork {
  private readonly logger = new Logger(RecoverLostWork.name);

  constructor(
    private readonly assets: AssetRepository,
    private readonly jobs: ProcessingJobRepository,
    private readonly tasks: ProcessingTaskRepository,
    private readonly queue: JobQueue,
    private readonly enqueue: EnqueueProcessing,
    private readonly settings: AssetMaintenanceSettings,
    private readonly transaction: TransactionRunner,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly metrics: ProcessingMetrics,
  ) {}

  async execute(): Promise<RecoveryReport> {
    const report: RecoveryReport = {
      recovered: [],
      failed: [],
      redrivenDeletions: [],
    };
    const now = this.clock.now().getTime();
    const s = this.settings.lostWork;
    const since = (ms: number) => new Date(now - ms);

    for (const assetId of await this.assets.findIdsInStatusSince({
      status: 'queued',
      changedBefore: since(s.queuedAfterMs),
      limit: s.maxPerRun,
    })) {
      await this.check(assetId, report, now);
    }
    for (const assetId of await this.assets.findIdsInStatusSince({
      status: 'processing',
      // The shorter threshold; a video's own is checked against its progress below.
      changedBefore: since(
        Math.min(s.processingAfterMs, s.videoProcessingAfterMs),
      ),
      limit: s.maxPerRun,
    })) {
      await this.check(assetId, report, now);
    }
    for (const assetId of await this.assets.findIdsInStatusSince({
      status: 'deleting',
      changedBefore: since(s.deletingAfterMs),
      limit: s.maxPerRun,
    })) {
      const job = deleteAssetJob(assetId);
      if (!(await this.queue.isLive(job.queue, job.id))) {
        await this.queue.requeue(job);
        report.redrivenDeletions.push(assetId);
        this.logger.warn(
          `Asset ${assetId}: deleting with no live delete job; enqueued it again`,
        );
      }
    }
    return report;
  }

  private async check(
    assetId: string,
    report: RecoveryReport,
    now: number,
  ): Promise<void> {
    const lost = (await this.jobs.listByAsset(assetId)).at(-1);
    if (!lost || lost.status === 'succeeded') return;
    if (!(await this.isLost(lost, now))) return;

    const outcome = await this.replace(assetId, lost.id);
    if (outcome !== 'changed') this.metrics.jobLost(lost.pipeline, outcome);
    if (outcome === 'recovered') {
      await this.enqueue.execute(assetId);
      report.recovered.push(lost.id);
      this.logger.warn(
        `Asset ${assetId}: processing job ${lost.id} was lost; a new job resumes it (recovery ${lost.recoveryCount + 1} of ${this.settings.lostWork.maxRecoveries})`,
      );
    } else if (outcome === 'failed') {
      report.failed.push(assetId);
      // Metric: streaming_processing_lost_total; rule StreamingProcessingLost (ADR 026).
      this.logger.error(
        `ALERT asset ${assetId}: processing was lost ${lost.recoveryCount + 1} times; it failed with ${PROCESSING_LOST}`,
      );
    }
  }

  /** No progress for the pipeline's threshold, and nothing for it live in the queue. */
  private async isLost(job: ProcessingJob, now: number): Promise<boolean> {
    const tasks = await this.tasks.listByJob(job.id);
    const s = this.settings.lostWork;
    const asset = await this.assets.findStatus(job.assetId);
    if (asset === 'processing') {
      const lastProgress = Math.max(
        job.updatedAt.getTime(),
        ...tasks.map((t) => t.updatedAt.getTime()),
      );
      const threshold =
        job.pipeline === 'video'
          ? s.videoProcessingAfterMs
          : s.processingAfterMs;
      if (now - lastProgress < threshold) return false;
    }
    const queue = PIPELINE_QUEUES[job.pipeline];
    const candidates = [job.id];
    if (job.pipeline === 'video') {
      candidates.push(
        finalizeJobId(job.id),
        ...tasks.filter((t) => !t.isFinished).map((t) => t.id),
      );
    }
    for (const id of candidates) {
      if (await this.queue.isLive(queue, id)) return false;
    }
    return true;
  }

  /** In one transaction: supersede the lost job (or fail the asset), under the asset's lock. */
  private replace(
    assetId: string,
    lostJobId: string,
  ): Promise<'recovered' | 'failed' | 'changed'> {
    return this.transaction.run(async () => {
      const asset = await this.assets.lockById(assetId);
      const lost = await this.jobs.findById(lostJobId);
      const latest = (await this.jobs.listByAsset(assetId)).at(-1);
      if (
        !asset ||
        (asset.status !== 'queued' && asset.status !== 'processing') ||
        !lost ||
        latest?.id !== lost.id ||
        lost.status === 'succeeded'
      ) {
        return 'changed';
      }
      const now = this.clock.now();
      const tasks = await this.tasks.listByJob(lost.id);
      for (const task of tasks.filter((t) => !t.isFinished)) {
        task.fail(JOB_LOST, now);
        await this.tasks.save(task);
      }

      if (lost.recoveryCount >= this.settings.lostWork.maxRecoveries) {
        if (!lost.isFinished) lost.fail(PROCESSING_LOST, now);
        await this.jobs.save(lost);
        if (asset.status === 'queued')
          asset.transitionTo('processing', { at: now });
        asset.transitionTo('failed', { at: now, errorCode: PROCESSING_LOST });
        await this.assets.save(asset);
        return 'failed';
      }

      if (!lost.isFinished) lost.fail(JOB_LOST, now);
      await this.jobs.save(lost);
      const next = ProcessingJob.replacing(lost, {
        id: this.ids.generate('job'),
        at: now,
        // The fan-out runs again, to enqueue only the renditions not yet done.
        redo: lost.pipeline === 'video' ? [STEPS.transcoding] : [],
      });
      await this.jobs.create(next);
      await this.tasks.addMany(
        tasks
          .filter((t) => t.status === 'succeeded')
          .map((t) =>
            ProcessingTask.inherited(t, { processingJobId: next.id, at: now }),
          ),
      );
      return 'recovered';
    });
  }
}
