import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { IdGenerator } from '../../../../../common/id/id-generator.js';
import { ImageProcessor } from '../../../../../common/media/image-processor.port.js';
import { StoragePort } from '../../../../../common/storage/storage.port.js';
import type { AssetOutput } from '../../../domain/asset-output.js';
import { ObjectKeys } from '../../../domain/object-keys.js';
import { AssetOutputRepository } from '../../ports/asset-output.repository.js';
import { PipelineSettings } from '../pipeline-settings.js';
import {
  STEPS,
  type PipelineStep,
  type StepCommit,
  type StepContext,
} from '../pipeline-step.js';

/**
 * Resized WebP copies of an image, behind `IMAGE_VARIANTS_ENABLED` (off by default; ADR 019).
 * One per configured width below the image's own (never upscaled), auto-rotated, with every
 * metadata block stripped (EXIF, GPS). Each is written to
 * `outputs/{assetId}/images/w{width}.webp`; writing it again on a retry is harmless.
 */
@Injectable()
export class ImageVariantsStep implements PipelineStep {
  readonly name = STEPS.imageVariants;

  constructor(
    private readonly storage: StoragePort,
    private readonly images: ImageProcessor,
    private readonly outputs: AssetOutputRepository,
    private readonly settings: PipelineSettings,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  async run({ asset, session, run }: StepContext): Promise<StepCommit | void> {
    const variants = this.settings.imageVariants;
    if (!variants.enabled) return;
    const displayedWidth = Number(asset.metadata.width);
    const widths = variants.widths.filter((w) => w < displayedWidth);
    if (widths.length === 0) return;

    // Images are at most UPLOAD_IMAGE_MAX_SIZE (50 MiB by default): decoding needs it all.
    const stream = await this.storage.getObjectStream(session.original);
    const chunks: Buffer[] = [];
    for await (const chunk of stream)
      chunks.push(Buffer.from(chunk as Uint8Array));
    const original = Buffer.concat(chunks);

    const outputs: AssetOutput[] = [];
    for (const width of widths) {
      run.signal.throwIfAborted();
      const image = await this.images.toWebp(original, {
        width,
        quality: variants.quality,
        maxPixels: this.settings.imageMaxPixels,
      });
      const name = `w${width}`;
      const location = ObjectKeys.imageVariant(asset.id, name, 'webp');
      await this.storage.putObject({
        ...location,
        body: image.data,
        contentType: 'image/webp',
      });
      outputs.push({
        id: this.ids.generate('out'),
        assetId: asset.id,
        kind: 'image_variant',
        objectKey: location.key,
        profileVersion: null,
        metadata: {
          name,
          contentType: 'image/webp',
          width: image.width,
          height: image.height,
          sizeBytes: image.data.length,
        },
        createdAt: this.clock.now(),
      });
    }
    return () => this.outputs.addMany(outputs);
  }
}
