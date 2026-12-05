import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { JobQueue } from '../../../../../common/jobs/job-queue.port.js';
import type {
  AudioEncoding,
  VideoEncoding,
} from '../../../../../common/media/transcoder.port.js';
import {
  outputFrameRate,
  planRenditions,
} from '../../../domain/encoding-profile.js';
import { ProcessingTask } from '../../../domain/processing-task.js';
import { ProcessingTaskRepository } from '../../ports/processing-task.repository.js';
import {
  STEPS,
  type PipelineStep,
  type StepCommit,
  type StepContext,
} from '../pipeline-step.js';
import { VIDEO_JOB_TYPES, finalizeJobId } from './video-jobs.js';
import { VideoSettings, transcodeTimeoutMs } from './video-settings.js';

/** What a rendition task's `spec` holds. */
export interface RenditionSpec {
  profileVersion: number;
  segmentSeconds: number;
  encoding: VideoEncoding;
}

/** What the audio task's `spec` holds. */
export interface AudioSpec {
  profileVersion: number;
  /** Absent on tasks planned before Task 10: the profile's. */
  segmentSeconds?: number;
  encoding: AudioEncoding;
}

/**
 * The video pipeline's fan-out (ADR 020): from the probed source and the current encoding
 * profile, one task per rendition (none larger than the source) and one for the audio
 * track when there is audio, each its own queue job, plus a finalize job that runs once
 * all of them have succeeded.
 *
 * The task rows are committed before the queue sees the jobs, so a child never starts
 * without its row. Both writes are idempotent (same ids), so a retry of this step only
 * repeats them; the checkpoint commits last.
 *
 * A job that replaces a lost one already has the lost job's finished renditions (ADR 025):
 * only the tasks not yet succeeded become child jobs, so the work resumes. With none left,
 * the finalize job runs at once.
 */
@Injectable()
export class TranscodingStep implements PipelineStep {
  readonly name = STEPS.transcoding;
  private readonly logger = new Logger(TranscodingStep.name);

  constructor(
    private readonly tasks: ProcessingTaskRepository,
    private readonly queue: JobQueue,
    private readonly settings: VideoSettings,
    private readonly clock: Clock,
  ) {}

  async run({ asset, run }: StepContext): Promise<StepCommit> {
    const profile = this.settings.profile;
    const source = videoFacts(asset.metadata);
    const frameRate = outputFrameRate(source, profile.video.maxFrameRate);
    const toneMapFrom = source.hdr
      ? {
          transfer: source.colorTransfer ?? 'smpte2084',
          primaries: source.colorPrimaries ?? 'bt2020',
          matrix: source.colorSpace ?? 'bt2020nc',
          range: source.colorRange ?? 'tv',
        }
      : null;
    const now = this.clock.now();

    const tasks = planRenditions(profile, source).map((rendition) =>
      ProcessingTask.plan({
        processingJobId: run.jobId,
        kind: 'rendition',
        name: rendition.name,
        weight: rendition.width * rendition.height,
        spec: {
          profileVersion: profile.version,
          segmentSeconds: profile.segmentSeconds,
          encoding: {
            width: rendition.width,
            height: rendition.height,
            frameRate,
            profile: profile.video.profile,
            pixelFormat: profile.video.pixelFormat,
            preset: profile.video.preset,
            crf: profile.video.crf,
            maxrateKbps: rendition.maxrateKbps,
            bufsizeKbps: rendition.bufsizeKbps,
            keyframeIntervalSeconds: profile.video.keyframeIntervalSeconds,
            toneMapFrom,
          } satisfies VideoEncoding,
        } satisfies RenditionSpec,
        at: now,
      }),
    );
    // No audio stream, no audio track: not an error.
    if (source.audioCodec) {
      tasks.push(
        ProcessingTask.plan({
          processingJobId: run.jobId,
          kind: 'audio',
          name: 'audio',
          weight: 0,
          spec: {
            profileVersion: profile.version,
            segmentSeconds: profile.segmentSeconds,
            encoding: profile.audio,
          } satisfies AudioSpec,
          at: now,
        }),
      );
    }

    await this.tasks.addMany(tasks);
    // Inherited renditions are succeeded already (same ids): only the rest are run.
    const toRun = (await this.tasks.listByJob(run.jobId)).filter(
      (task) => task.status !== 'succeeded',
    );
    const inherited = tasks.length - toRun.length;
    const timeoutMs = transcodeTimeoutMs(
      source.durationSeconds,
      this.settings.timeout,
    );
    const payload = { assetId: asset.id, processingJobId: run.jobId };
    await this.queue.enqueueFlow({
      parent: {
        queue: 'video',
        id: finalizeJobId(run.jobId),
        type: VIDEO_JOB_TYPES.finalize,
        payload,
        // It downloads the lowest rendition and decodes it for thumbnails: as long as a child.
        timeoutMs,
      },
      children: toRun.map((task) => ({
        queue: 'video',
        id: task.id,
        type:
          task.kind === 'rendition'
            ? VIDEO_JOB_TYPES.rendition
            : VIDEO_JOB_TYPES.audio,
        payload,
        timeoutMs,
      })),
    });
    this.logger.log(
      `Asset ${asset.id}: ${tasks.map((t) => t.name).join(', ')} with profile v${profile.version} at ${frameRate} fps${toneMapFrom ? ', tone-mapped from HDR' : ''}${inherited > 0 ? `; ${inherited} already done, ${toRun.map((t) => t.name).join(', ') || 'none'} to encode` : ''}`,
    );
    return (fresh) =>
      fresh.useProfileVersion(profile.version, this.clock.now());
  }
}

interface VideoFacts {
  width: number;
  height: number;
  durationSeconds: number;
  frameRate: number | null;
  frameRateRational: string | null;
  hdr: boolean;
  colorTransfer: string | null;
  colorPrimaries: string | null;
  colorSpace: string | null;
  colorRange: string | null;
  audioCodec: string | null;
}

/** What the metadata step recorded about the source. */
function videoFacts(metadata: Readonly<Record<string, unknown>>): VideoFacts {
  const width = Number(metadata.width);
  const height = Number(metadata.height);
  const durationSeconds = Number(metadata.durationSeconds);
  if (!(width > 0 && height > 0 && durationSeconds > 0)) {
    throw new Error('The video has no recorded dimensions or duration');
  }
  const text = (key: string) =>
    typeof metadata[key] === 'string' ? (metadata[key] as string) : null;
  return {
    width,
    height,
    durationSeconds,
    frameRate:
      typeof metadata.frameRate === 'number' ? metadata.frameRate : null,
    frameRateRational: text('frameRateRational'),
    hdr: metadata.hdr === true,
    colorTransfer: text('colorTransfer'),
    colorPrimaries: text('colorPrimaries'),
    colorSpace: text('colorSpace'),
    colorRange: text('colorRange'),
    audioCodec: text('audioCodec'),
  };
}
