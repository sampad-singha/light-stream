import { readFile } from 'node:fs/promises';
import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { IdGenerator } from '../../../../../common/id/id-generator.js';
import {
  parseMediaPlaylist,
  segmentStarts,
} from '../../../../../common/media/hls-playlist.js';
import { ImageProcessor } from '../../../../../common/media/image-processor.port.js';
import { TranscoderPort } from '../../../../../common/media/transcoder.port.js';
import { StoragePort } from '../../../../../common/storage/storage.port.js';
import { Workspaces } from '../../../../../common/workspace/workspaces.port.js';
import { ObjectKeys } from '../../../domain/object-keys.js';
import {
  isUsablePoster,
  posterCandidateTimes,
} from '../../../domain/poster.js';
import { AssetOutputRepository } from '../../ports/asset-output.repository.js';
import { ProcessingTaskRepository } from '../../ports/processing-task.repository.js';
import {
  STEPS,
  type PipelineStep,
  type StepCommit,
  type StepContext,
} from '../pipeline-step.js';
import { downloadTo, readText } from './stored-files.js';
import { VideoSettings } from './video-settings.js';

/**
 * The poster (ADR 021): a frame from the top rendition at 10 % of the duration (at least
 * 1 s), else 20 %, 30 %, then 5 %, skipping near-black and flat frames; when every candidate
 * fails, the first. Only the init segment and the segment holding each candidate are
 * downloaded. Stored as a JPEG at most 1280 wide, `outputs/{id}/v{n}/poster.jpg`.
 */
@Injectable()
export class PosterStep implements PipelineStep {
  readonly name = STEPS.poster;
  private readonly logger = new Logger(PosterStep.name);

  constructor(
    private readonly tasks: ProcessingTaskRepository,
    private readonly storage: StoragePort,
    private readonly transcoder: TranscoderPort,
    private readonly images: ImageProcessor,
    private readonly workspaces: Workspaces,
    private readonly outputs: AssetOutputRepository,
    private readonly settings: VideoSettings,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  async run({ asset, run }: StepContext): Promise<StepCommit> {
    const version = asset.profileVersion;
    if (version === null)
      throw new Error(`Asset ${asset.id} has no profile version`);
    const renditions = (await this.tasks.listByJob(run.jobId)).filter(
      (t) => t.kind === 'rendition',
    );
    // The largest rendition: the sharpest frame there is without the original.
    const top = renditions.reduce((a, b) =>
      Number(a.result?.width) * Number(a.result?.height) >=
      Number(b.result?.width) * Number(b.result?.height)
        ? a
        : b,
    );
    const playlist = parseMediaPlaylist(
      await readText(
        this.storage,
        ObjectKeys.hlsRenditionPlaylist(asset.id, version, top.name),
      ),
    );
    const starts = segmentStarts(playlist.segments);
    const durationSeconds = playlist.segments.reduce(
      (sum, s) => sum + s.durationSeconds,
      0,
    );

    const workspace = await this.workspaces.open(`${run.jobId}-poster`);
    try {
      let chosen: { frame: Buffer; atSeconds: number } | null = null;
      let first: { frame: Buffer; atSeconds: number } | null = null;
      for (const [i, atSeconds] of posterCandidateTimes(
        durationSeconds,
      ).entries()) {
        const segment = Math.max(
          0,
          starts.findLastIndex((s) => s <= atSeconds),
        );
        // The init segment plus one media segment is a playable fragmented MP4.
        const piece = workspace.file(`piece_${i}.mp4`);
        await downloadTo(
          this.storage,
          ObjectKeys.hlsInitSegment(asset.id, version, top.name),
          piece,
          run.signal,
        );
        await downloadTo(
          this.storage,
          ObjectKeys.hlsSegment(asset.id, version, top.name, segment),
          piece,
          run.signal,
          true,
        );
        const png = workspace.file(`candidate_${i}.png`);
        await this.transcoder.captureFrame({
          source: piece,
          atSeconds: Math.max(0, atSeconds - starts[segment]!),
          output: png,
          signal: run.signal,
        });
        const frame = await readFile(png);
        first ??= { frame, atSeconds };
        if (
          isUsablePoster(
            await this.images.frameStats(frame),
            this.settings.poster,
          )
        ) {
          chosen = { frame, atSeconds };
          break;
        }
        this.logger.debug(
          `Asset ${asset.id}: the frame at ${atSeconds} s is blank`,
        );
      }
      const pick = chosen ?? first!;
      if (!chosen) {
        this.logger.log(
          `Asset ${asset.id}: every poster candidate is blank; using the first`,
        );
      }

      const jpeg = await this.images.toJpeg(pick.frame, {
        maxWidth: this.settings.poster.maxWidth,
        quality: this.settings.poster.quality,
      });
      const location = ObjectKeys.poster(asset.id, version);
      await this.storage.putObject({
        ...location,
        body: jpeg.data,
        contentType: 'image/jpeg',
      });
      const output = {
        id: this.ids.generate('out'),
        assetId: asset.id,
        kind: 'poster' as const,
        objectKey: location.key,
        profileVersion: version,
        metadata: {
          width: jpeg.width,
          height: jpeg.height,
          atSeconds: pick.atSeconds,
          contentType: 'image/jpeg',
        },
        createdAt: this.clock.now(),
      };
      return () => this.outputs.addMany([output]);
    } finally {
      await workspace.remove();
    }
  }
}
