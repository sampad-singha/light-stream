import { mkdir, readFile } from 'node:fs/promises';
import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { IdGenerator } from '../../../../../common/id/id-generator.js';
import { parseMediaPlaylist } from '../../../../../common/media/hls-playlist.js';
import { ImageProcessor } from '../../../../../common/media/image-processor.port.js';
import { TranscoderPort } from '../../../../../common/media/transcoder.port.js';
import { StoragePort } from '../../../../../common/storage/storage.port.js';
import { Workspaces } from '../../../../../common/workspace/workspaces.port.js';
import type { AssetOutput } from '../../../domain/asset-output.js';
import { ObjectKeys } from '../../../domain/object-keys.js';
import {
  buildThumbnailVtt,
  sheetCount,
  sheetName,
  tileHeightFor,
  type ThumbnailLayout,
} from '../../../domain/thumbnails.js';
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

/** The WebVTT index's file name, beside its sheets. */
export const THUMBNAIL_VTT = 'thumbnails.vtt';

/**
 * The thumbnail strip, behind `THUMBNAILS_ENABLED` (on by default; ADR 021): one frame every
 * 10 s from the LOWEST rendition (small, and it's what a scrubbing preview shows), 160 px
 * wide, tiled 10 × 10 per JPEG sheet, with a WebVTT index whose `#xywh=` fragments point
 * into the sheets by relative name. Stored under `outputs/{id}/v{n}/thumbs/`.
 */
@Injectable()
export class ThumbnailsStep implements PipelineStep {
  readonly name = STEPS.thumbnails;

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

  async run({ asset, run }: StepContext): Promise<StepCommit | void> {
    const config = this.settings.thumbnails;
    if (!config.enabled) return;
    const version = asset.profileVersion;
    if (version === null)
      throw new Error(`Asset ${asset.id} has no profile version`);
    const renditions = (await this.tasks.listByJob(run.jobId)).filter(
      (t) => t.kind === 'rendition',
    );
    const lowest = renditions.reduce((a, b) =>
      Number(a.result?.width) * Number(a.result?.height) <=
      Number(b.result?.width) * Number(b.result?.height)
        ? a
        : b,
    );
    const playlist = parseMediaPlaylist(
      await readText(
        this.storage,
        ObjectKeys.hlsRenditionPlaylist(asset.id, version, lowest.name),
      ),
    );
    const durationSeconds = playlist.segments.reduce(
      (sum, s) => sum + s.durationSeconds,
      0,
    );

    const workspace = await this.workspaces.open(`${run.jobId}-thumbnails`);
    try {
      // Init plus every segment, back to back: the whole rendition as one fragmented MP4.
      const video = workspace.file('lowest.mp4');
      await downloadTo(
        this.storage,
        ObjectKeys.hlsInitSegment(asset.id, version, lowest.name),
        video,
        run.signal,
      );
      for (const index of playlist.segments.keys()) {
        await downloadTo(
          this.storage,
          ObjectKeys.hlsSegment(asset.id, version, lowest.name, index),
          video,
          run.signal,
          true,
        );
      }
      const framesDir = workspace.file('frames');
      await mkdir(framesDir);
      const frames = await this.transcoder.captureFrames({
        source: video,
        everySeconds: config.intervalSeconds,
        width: config.width,
        outputDir: framesDir,
        signal: run.signal,
      });
      if (frames.length === 0) {
        throw new Error(`Asset ${asset.id}: no frames for the thumbnail strip`);
      }

      const layout: ThumbnailLayout = {
        intervalSeconds: config.intervalSeconds,
        columns: config.columns,
        rows: config.rows,
        tileWidth: config.width,
        tileHeight: tileHeightFor(config.width, {
          width: Number(lowest.result?.width),
          height: Number(lowest.result?.height),
        }),
      };
      const perSheet = layout.columns * layout.rows;
      const now = this.clock.now();
      const outputs: AssetOutput[] = [];
      for (let sheet = 0; sheet < sheetCount(frames.length, layout); sheet++) {
        run.signal.throwIfAborted();
        const tiles = await Promise.all(
          frames
            .slice(sheet * perSheet, (sheet + 1) * perSheet)
            .map((file) => readFile(file)),
        );
        const image = await this.images.tile(tiles, {
          columns: layout.columns,
          tileWidth: layout.tileWidth,
          tileHeight: layout.tileHeight,
          quality: config.quality,
        });
        const location = ObjectKeys.thumbnail(
          asset.id,
          version,
          sheetName(sheet),
        );
        await this.storage.putObject({
          ...location,
          body: image.data,
          contentType: 'image/jpeg',
        });
        outputs.push({
          id: this.ids.generate('out'),
          assetId: asset.id,
          kind: 'thumbnail_sheet',
          objectKey: location.key,
          profileVersion: version,
          metadata: {
            sheet,
            width: image.width,
            height: image.height,
            tiles: tiles.length,
          },
          createdAt: now,
        });
      }

      const vtt = buildThumbnailVtt({
        count: frames.length,
        durationSeconds,
        layout,
      });
      const vttLocation = ObjectKeys.thumbnail(
        asset.id,
        version,
        THUMBNAIL_VTT,
      );
      await this.storage.putObject({
        ...vttLocation,
        body: vtt,
        contentType: 'text/vtt',
      });
      outputs.push({
        id: this.ids.generate('out'),
        assetId: asset.id,
        kind: 'thumbnail_vtt',
        objectKey: vttLocation.key,
        profileVersion: version,
        metadata: {
          count: frames.length,
          intervalSeconds: layout.intervalSeconds,
          tileWidth: layout.tileWidth,
          tileHeight: layout.tileHeight,
        },
        createdAt: now,
      });
      return () => this.outputs.addMany(outputs);
    } finally {
      await workspace.remove();
    }
  }
}
