import { createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { JobDeferral } from '../../../../../common/jobs/job-errors.js';
import type { JobRun } from '../../../../../common/jobs/job-queue.port.js';
import {
  MediaUnreadableError,
  TranscoderPort,
} from '../../../../../common/media/transcoder.port.js';
import { StoragePort } from '../../../../../common/storage/storage.port.js';
import { TransactionRunner } from '../../../../../common/transaction/transaction-runner.js';
import {
  Workspaces,
  type Workspace,
} from '../../../../../common/workspace/workspaces.port.js';
import {
  CorruptFileError,
  InsufficientWorkerDiskError,
} from '../../../domain/errors.js';
import { ObjectKeys } from '../../../domain/object-keys.js';
import type { ProcessingTask } from '../../../domain/processing-task.js';
import { AssetRepository } from '../../ports/asset.repository.js';
import { ProcessingJobRepository } from '../../ports/processing-job.repository.js';
import { ProcessingTaskRepository } from '../../ports/processing-task.repository.js';
import { ProgressReporter } from './progress-reporter.js';
import type { AudioSpec, RenditionSpec } from './transcoding.step.js';
import { VideoSettings } from './video-settings.js';

/**
 * Runs one of a video's child jobs, a rendition or the audio track (ADR 020):
 *
 * 1. **Disk admission:** only with source size × factor + headroom free. Otherwise the job
 *    goes back to its queue after ~2 min, attempt unused; after 6 h of that it fails with
 *    INSUFFICIENT_WORKER_DISK (and an alert in the log).
 * 2. The task starts (attempt counted).
 * 3. In its own workspace: the original is downloaded (streamed), encoded (progress at most
 *    every 10 s, a stalled encoder killed), the rendition measured, then uploaded.
 * 4. The task succeeds with what was produced. The workspace is deleted in `finally`.
 *
 * A task whose processing job already finished (another task failed it) does nothing.
 */
@Injectable()
export class RunVideoTask {
  private readonly logger = new Logger(RunVideoTask.name);

  constructor(
    private readonly tasks: ProcessingTaskRepository,
    private readonly jobs: ProcessingJobRepository,
    private readonly assets: AssetRepository,
    private readonly storage: StoragePort,
    private readonly transcoder: TranscoderPort,
    private readonly workspaces: Workspaces,
    private readonly settings: VideoSettings,
    private readonly transaction: TransactionRunner,
    private readonly clock: Clock,
  ) {}

  async execute(run: JobRun): Promise<void> {
    const task = await this.tasks.findById(run.id);
    if (!task) {
      this.logger.warn(`Task ${run.id} no longer exists; skipping it`);
      return;
    }
    if (task.isFinished) return;
    const job = await this.jobs.findById(task.processingJobId);
    if (!job || job.isFinished) {
      // Another task failed the video, or it is gone: nothing left to make.
      task.fail('ASSET_NOT_PROCESSABLE', this.clock.now());
      await this.tasks.save(task);
      return;
    }
    const asset = await this.assets.findById(job.assetId);
    if (!asset) throw new Error(`Asset ${job.assetId} no longer exists`);
    const sourceBytes = Number(asset.metadata.sizeBytes);
    const durationSeconds = Number(asset.metadata.durationSeconds);

    await this.admit(task, sourceBytes);
    await this.transaction.run(async () => {
      const current = await this.tasks.findById(task.id);
      current?.start(this.clock.now());
      if (current) await this.tasks.save(current);
    });

    const workspace = await this.workspaces.open(task.id);
    try {
      const source = workspace.file('source');
      await pipeline(
        await this.storage.getObjectStream(ObjectKeys.original(asset.id)),
        createWriteStream(source),
        { signal: run.signal },
      );
      const result =
        task.kind === 'rendition'
          ? await this.rendition(
              task,
              asset.id,
              workspace,
              source,
              durationSeconds,
              run.signal,
            )
          : await this.audio(
              task,
              asset.id,
              workspace,
              source,
              durationSeconds,
              run.signal,
            );

      await this.transaction.run(async () => {
        const current = await this.tasks.findById(task.id);
        if (current?.status !== 'running') return;
        current.succeed(result, this.clock.now());
        await this.tasks.save(current);
        await this.tasks.refreshJobProgress(task.processingJobId);
      });
      this.logger.log(`Task ${task.id} done`);
    } finally {
      await workspace.remove();
    }
  }

  /** Throws `JobDeferral` (wait, no attempt used) or, after too long, a permanent error. */
  private async admit(
    task: ProcessingTask,
    sourceBytes: number,
  ): Promise<void> {
    const disk = this.settings.disk;
    const needed = Math.ceil(
      sourceBytes * disk.sourceFactor + disk.headroomBytes,
    );
    const free = await this.workspaces.freeBytes();
    if (free >= needed) return;

    const now = this.clock.now();
    const waited = now.getTime() - (task.waitingForDiskSince ?? now).getTime();
    if (waited >= disk.maxWaitMs) {
      // TODO(Task 15): a metric and an alert rule; until then this log line is the alert.
      this.logger.error(
        `ALERT insufficient worker disk: task ${task.id} needs ${needed} bytes free, the worker has ${free}; waited ${Math.round(waited / 60_000)} min. Grow the video workers' disk (docs/processing.md).`,
      );
      throw new InsufficientWorkerDiskError(task.id, needed, free, waited);
    }
    if (!task.waitingForDiskSince) {
      task.waitForDisk(now);
      await this.tasks.save(task);
    }
    const delayMs = Math.round(
      disk.retryDelayMs * (1 + disk.jitter * (2 * Math.random() - 1)),
    );
    this.logger.warn(
      `Task ${task.id} needs ${needed} bytes free, the worker has ${free}; back in the queue in ${Math.round(delayMs / 1000)} s`,
    );
    throw new JobDeferral(
      delayMs,
      `needs ${needed} bytes of disk, ${free} free`,
    );
  }

  private async rendition(
    task: ProcessingTask,
    assetId: string,
    workspace: Workspace,
    source: string,
    durationSeconds: number,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const spec = task.spec as unknown as RenditionSpec;
    const output = workspace.file('video.mp4');
    const progress = this.progress(task);
    await this.encode(assetId, progress, () =>
      this.transcoder.encodeVideo({
        source,
        output,
        durationSeconds,
        signal,
        encoding: spec.encoding,
        onProgress: (fraction) => progress.report(fraction),
      }),
    );
    const measured = await this.transcoder.measureBitrate(
      output,
      spec.segmentSeconds,
      signal,
    );
    const location = ObjectKeys.renditionVideo(
      assetId,
      spec.profileVersion,
      task.name,
    );
    const { size } = await stat(output);
    await this.storage.putFile({
      ...location,
      filePath: output,
      contentType: 'video/mp4',
    });
    return {
      objectKey: location.key,
      width: spec.encoding.width,
      height: spec.encoding.height,
      frameRate: spec.encoding.frameRate,
      averageBitrate: measured.averageBitrate,
      peakBitrate: measured.peakBitrate,
      bitrateWindowSeconds: measured.windowSeconds,
      sizeBytes: size,
    };
  }

  private async audio(
    task: ProcessingTask,
    assetId: string,
    workspace: Workspace,
    source: string,
    durationSeconds: number,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const spec = task.spec as unknown as AudioSpec;
    const output = workspace.file('audio.m4a');
    const progress = this.progress(task);
    await this.encode(assetId, progress, () =>
      this.transcoder.encodeAudio({
        source,
        output,
        durationSeconds,
        signal,
        encoding: spec.encoding,
        onProgress: (fraction) => progress.report(fraction),
      }),
    );
    const location = ObjectKeys.audioTrack(assetId, spec.profileVersion);
    const { size } = await stat(output);
    await this.storage.putFile({
      ...location,
      filePath: output,
      contentType: 'audio/mp4',
    });
    return {
      objectKey: location.key,
      codec: spec.encoding.codec,
      bitrate: spec.encoding.bitrateKbps * 1000,
      channels: spec.encoding.channels,
      sampleRate: spec.encoding.sampleRate,
      sizeBytes: size,
    };
  }

  /** Progress for this task, written at most every PROGRESS_WRITE_INTERVAL. */
  private progress(task: ProcessingTask): ProgressReporter {
    return new ProgressReporter(
      (percent) =>
        this.tasks.recordProgress(task.id, task.processingJobId, percent),
      this.settings.progressWriteIntervalMs,
      () => this.clock.now().getTime(),
    );
  }

  /** Runs an encode; a source the encoder can't decode is the file's fault (permanent). */
  private async encode(
    assetId: string,
    progress: ProgressReporter,
    work: () => Promise<void>,
  ): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (error instanceof MediaUnreadableError) {
        throw new CorruptFileError(assetId, error.detail);
      }
      throw error;
    } finally {
      await progress.flush();
    }
  }
}
