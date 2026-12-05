import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { ImageProcessor } from '../../../../../common/media/image-processor.port.js';
import {
  HDR_TRANSFERS,
  MediaUnreadableError,
  TranscoderPort,
} from '../../../../../common/media/transcoder.port.js';
import { StoragePort } from '../../../../../common/storage/storage.port.js';
import type { Asset } from '../../../domain/asset.js';
import {
  CorruptFileError,
  DurationTooLongError,
  ImageDimensionsTooLargeError,
  ResolutionTooHighError,
} from '../../../domain/errors.js';
import { PipelineSettings } from '../pipeline-settings.js';
import { VideoSettings } from '../video/video-settings.js';
import {
  STEPS,
  type PipelineStep,
  type StepCommit,
  type StepContext,
} from '../pipeline-step.js';
import { StorageByteSource } from '../storage-byte-source.js';

/** Image headers rarely lie past the first 64 KiB; a big EXIF block can push them further. */
const IMAGE_HEADER_MAX_BYTES = 1024 * 1024;
/** Lifetime of the presigned GET ffprobe reads a video through. */
const PROBE_URL_TTL_SECONDS = 15 * 60;

/**
 * Light metadata (ADR 019), into `asset.metadata`:
 * - images: width and height (as displayed, after EXIF rotation) from the header only.
 *   Over `IMAGE_MAX_PIXELS` fails with IMAGE_DIMENSIONS_TOO_LARGE;
 * - videos: ffprobe through a presigned GET (it reads only what it needs): duration,
 *   dimensions as displayed, codecs, frame rate, colour (HDR, bit depth). Unreadable media
 *   or no video stream fails with CORRUPT_FILE; over VIDEO_MAX_DURATION with
 *   DURATION_TOO_LONG; above 4K with RESOLUTION_TOO_HIGH (ADR 020);
 * - documents and files: nothing yet (page and slide counts are skipped for now).
 */
@Injectable()
export class MetadataStep implements PipelineStep {
  readonly name = STEPS.metadataExtraction;

  constructor(
    private readonly storage: StoragePort,
    private readonly images: ImageProcessor,
    private readonly transcoder: TranscoderPort,
    private readonly settings: PipelineSettings,
    private readonly videoLimits: VideoSettings,
    private readonly clock: Clock,
  ) {}

  async run({ asset, session, run }: StepContext): Promise<StepCommit | void> {
    if (asset.type === 'image') return this.image(asset, session.original);
    if (asset.type === 'video') {
      return this.video(asset, session.original, run.signal);
    }
  }

  private async image(
    asset: Asset,
    original: { bucket: 'originals'; key: string },
  ): Promise<StepCommit> {
    const head = await this.storage.headObject(original);
    if (!head)
      throw new Error(
        `Asset ${asset.id}: its original is missing from storage`,
      );
    const source = new StorageByteSource(
      this.storage,
      original,
      head.sizeBytes,
    );

    let size = this.images.readSize(
      await source.read(0, this.settings.headBytes - 1),
    );
    if (!size && head.sizeBytes > this.settings.headBytes) {
      size = this.images.readSize(
        await source.read(0, IMAGE_HEADER_MAX_BYTES - 1),
      );
    }
    if (!size) {
      throw new CorruptFileError(
        asset.id,
        'the image header could not be read',
      );
    }
    if (size.width * size.height > this.settings.imageMaxPixels) {
      throw new ImageDimensionsTooLargeError(
        asset.id,
        size.width,
        size.height,
        this.settings.imageMaxPixels,
      );
    }
    // EXIF orientations 5–8 turn the image a quarter: it displays with sides swapped.
    const turned = size.orientation !== null && size.orientation >= 5;
    const facts = {
      width: turned ? size.height : size.width,
      height: turned ? size.width : size.height,
    };
    return (fresh) => fresh.recordMetadata(facts, this.clock.now());
  }

  private async video(
    asset: Asset,
    original: { bucket: 'originals'; key: string },
    signal: AbortSignal,
  ): Promise<StepCommit> {
    const { url } = await this.storage.presignGet({
      ...original,
      expiresInSeconds: PROBE_URL_TTL_SECONDS,
    });
    let probe;
    try {
      probe = await this.transcoder.probe(url, signal);
    } catch (error) {
      if (error instanceof MediaUnreadableError) {
        throw new CorruptFileError(asset.id, error.detail);
      }
      throw error;
    }
    const video = probe.video;
    if (!video)
      throw new CorruptFileError(asset.id, 'the file has no video stream');
    const durationSeconds = probe.durationSeconds;
    if (!durationSeconds || durationSeconds <= 0) {
      throw new CorruptFileError(
        asset.id,
        'the video has no readable duration',
      );
    }
    if (durationSeconds > this.videoLimits.maxDurationSeconds) {
      throw new DurationTooLongError(
        asset.id,
        durationSeconds,
        this.videoLimits.maxDurationSeconds,
      );
    }

    // As it displays: non-square pixels stretched out, then a quarter turn swaps the sides.
    const stretched = Math.round(video.width * video.sampleAspectRatio);
    const turned = video.rotation === 90 || video.rotation === 270;
    const width = turned ? video.height : stretched;
    const height = turned ? stretched : video.height;
    if (
      Math.max(width, height) > this.videoLimits.maxLongSide ||
      Math.min(width, height) > this.videoLimits.maxShortSide
    ) {
      throw new ResolutionTooHighError(
        asset.id,
        width,
        height,
        this.videoLimits.maxLongSide,
        this.videoLimits.maxShortSide,
      );
    }
    const hdr =
      video.colorTransfer !== null &&
      HDR_TRANSFERS.includes(video.colorTransfer);
    const facts = {
      durationSeconds,
      width,
      height,
      videoCodec: video.codec,
      frameRate: video.frameRate,
      frameRateRational: video.frameRateRational,
      rotation: video.rotation,
      bitDepth: video.bitDepth,
      hdr,
      colorTransfer: video.colorTransfer,
      colorPrimaries: video.colorPrimaries,
      colorSpace: video.colorSpace,
      colorRange: video.colorRange,
      audioCodec: probe.audio?.codec ?? null,
      audioChannels: probe.audio?.channels ?? null,
      audioSampleRate: probe.audio?.sampleRate ?? null,
      bitRate: probe.bitRate,
      container: probe.formatName,
    };
    return (fresh) => fresh.recordMetadata(facts, this.clock.now());
  }
}
