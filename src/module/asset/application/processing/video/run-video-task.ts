import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { JobDeferral } from '../../../../../common/jobs/job-errors.js';
import type { JobRun } from '../../../../../common/jobs/job-queue.port.js';
import {
  PackagerPort,
  type PackagedTrack,
} from '../../../../../common/media/packager.port.js';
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
import { isDeletedOrDeleting } from '../../../domain/asset-status.js';
import {
  AssetDeletedError,
  CorruptFileError,
  InsufficientWorkerDiskError,
} from '../../../domain/errors.js';
import { ObjectKeys, type ObjectKeyRef } from '../../../domain/object-keys.js';
import type { ProcessingTask } from '../../../domain/processing-task.js';
import { AssetRepository } from '../../ports/asset.repository.js';
import { ProcessingJobRepository } from '../../ports/processing-job.repository.js';
import { ProcessingTaskRepository } from '../../ports/processing-task.repository.js';
import { UploadSessionRepository } from '../../ports/upload-session.repository.js';
import { ProcessingCancellation } from '../processing-cancellation.js';
import { ProgressReporter } from './progress-reporter.js';
import type { AudioSpec, RenditionSpec } from './transcoding.step.js';
import { VideoSettings } from './video-settings.js';
import { ProcessingMetrics } from '../processing-metrics.js';

/**
 * Runs one of a video's child jobs, a rendition or the audio track (ADR 020):
 *
 * 1. **Disk admission:** only with source size × factor + headroom free. Otherwise the job
 *    goes back to its queue after ~2 min, attempt unused; after 6 h of that it fails with
 *    INSUFFICIENT_WORKER_DISK (and an alert in the log).
 * 2. The task starts (attempt counted).
 * 3. In its own workspace: the original is downloaded (streamed), encoded (progress at most
 *    every 10 s, a stalled encoder killed), cut into HLS, and the segments and playlist
 *    uploaded. Bitrates are measured on the real segments (ADR 021).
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
    private readonly sessions: UploadSessionRepository,
    private readonly storage: StoragePort,
    private readonly transcoder: TranscoderPort,
    private readonly packager: PackagerPort,
    private readonly workspaces: Workspaces,
    private readonly settings: VideoSettings,
    private readonly transaction: TransactionRunner,
    private readonly cancellation: ProcessingCancellation,
    private readonly clock: Clock,
    private readonly metrics: ProcessingMetrics,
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
    if (isDeletedOrDeleting(asset.status)) {
      // Fails the task, and with it the job (permanent); the asset is left to its deletion.
      throw new AssetDeletedError(asset.id, asset.status);
    }
    const session = await this.sessions.findByAssetId(asset.id);
    if (!session) throw new Error(`Asset ${asset.id} has no upload session`);
    const sourceBytes = Number(asset.metadata.sizeBytes);
    const durationSeconds = Number(asset.metadata.durationSeconds);

    await this.admit(task, sourceBytes);
    await this.transaction.run(async () => {
      const current = await this.tasks.findById(task.id);
      current?.start(this.clock.now());
      if (current) await this.tasks.save(current);
    });

    const watch = this.cancellation.watch(asset.id, run.signal);
    const signal = watch.signal;
    const workspace = await this.workspaces.open(task.id);
    try {
      const source = workspace.file('source');
      await pipeline(
        await this.storage.getObjectStream(session.original),
        createWriteStream(source),
        { signal },
      );
      const result =
        task.kind === 'rendition'
          ? await this.rendition(
              task,
              asset.id,
              workspace,
              source,
              durationSeconds,
              signal,
            )
          : await this.audio(
              task,
              asset.id,
              workspace,
              source,
              durationSeconds,
              signal,
            );

      await this.transaction.run(async () => {
        const current = await this.tasks.findById(task.id);
        if (current?.status !== 'running') return;
        current.succeed(result, this.clock.now());
        await this.tasks.save(current);
        await this.tasks.refreshJobProgress(task.processingJobId);
      });
      this.logger.log(`Task ${task.id} done`);
    } catch (error) {
      throw watch.translate(error);
    } finally {
      watch.stop();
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
      // Metric: streaming_worker_disk_insufficient_total; rule StreamingWorkerDiskInsufficient.
      this.metrics.diskInsufficient();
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
    const encoded = workspace.file('video.mp4');
    const progress = this.progress(task);
    await this.encode(assetId, progress, () =>
      this.transcoder.encodeVideo({
        source,
        output: encoded,
        durationSeconds,
        signal,
        encoding: spec.encoding,
        onProgress: (fraction) => progress.report(fraction),
      }),
    );
    const track = await this.publish(
      assetId,
      spec.profileVersion,
      task.name,
      'video',
      encoded,
      spec.segmentSeconds,
      workspace,
      signal,
    );
    return {
      width: spec.encoding.width,
      height: spec.encoding.height,
      frameRate: spec.encoding.frameRate,
      ...trackFacts(track),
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
    const encoded = workspace.file('audio.m4a');
    const progress = this.progress(task);
    await this.encode(assetId, progress, () =>
      this.transcoder.encodeAudio({
        source,
        output: encoded,
        durationSeconds,
        signal,
        encoding: spec.encoding,
        onProgress: (fraction) => progress.report(fraction),
      }),
    );
    const track = await this.publish(
      assetId,
      spec.profileVersion,
      AUDIO_RENDITION,
      'audio',
      encoded,
      spec.segmentSeconds ?? this.settings.profile.segmentSeconds,
      workspace,
      signal,
    );
    return {
      channels: spec.encoding.channels,
      sampleRate: spec.encoding.sampleRate,
      ...trackFacts(track),
    };
  }

  /**
   * Cuts the encoded track into HLS (locally), uploads the segments, then its playlist last,
   * and deletes the local encode: no intermediate MP4 is kept anywhere (ADR 021).
   */
  private async publish(
    assetId: string,
    profileVersion: number,
    rendition: string,
    kind: 'video' | 'audio',
    encoded: string,
    segmentSeconds: number,
    workspace: Workspace,
    signal: AbortSignal,
  ): Promise<PackagedTrack> {
    const outputDir = workspace.file('hls');
    await mkdir(outputDir, { recursive: true });
    const track = await this.packager.packageHls({
      source: encoded,
      outputDir,
      segmentSeconds,
      kind,
      signal,
    });
    await rm(encoded, { force: true });
    const playlist = track.files.at(-1)!;
    const media = track.files.slice(0, -1);
    const upload = (file: (typeof track.files)[number]) => {
      signal.throwIfAborted();
      return this.storage.putFile({
        ...hlsObject(assetId, profileVersion, rendition, file.name),
        filePath: file.path,
        contentType: file.contentType,
      });
    };
    for (let i = 0; i < media.length; i += UPLOAD_CONCURRENCY) {
      await Promise.all(media.slice(i, i + UPLOAD_CONCURRENCY).map(upload));
    }
    // Last: a playlist never names a segment that isn't there yet.
    await upload(playlist);
    return track;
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

/** Segments uploaded at once. */
const UPLOAD_CONCURRENCY = 4;
/** The audio track's directory, beside the video renditions'. */
export const AUDIO_RENDITION = 'audio';

/** What the finalize job needs from a packaged track (master playlist, poster, strip). */
function trackFacts(track: PackagedTrack): Record<string, unknown> {
  return {
    codecs: track.codecs,
    averageBitrate: track.averageBitrate,
    peakBitrate: track.peakBitrate,
    durationSeconds: track.durationSeconds,
    segmentCount: track.segments.length,
    sizeBytes: track.segments.reduce((sum, s) => sum + s.sizeBytes, 0),
  };
}

/** Where one of a rendition's HLS files goes. */
export function hlsObject(
  assetId: string,
  profileVersion: number,
  rendition: string,
  fileName: string,
): ObjectKeyRef {
  if (fileName === 'index.m3u8') {
    return ObjectKeys.hlsRenditionPlaylist(assetId, profileVersion, rendition);
  }
  if (fileName === 'init.mp4') {
    return ObjectKeys.hlsInitSegment(assetId, profileVersion, rendition);
  }
  const segment = /^seg_(\d+)\.m4s$/.exec(fileName);
  if (segment) {
    return ObjectKeys.hlsSegment(
      assetId,
      profileVersion,
      rendition,
      Number(segment[1]),
    );
  }
  throw new Error(`Unexpected HLS file: ${fileName}`);
}
