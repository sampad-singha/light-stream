import { Injectable } from '@nestjs/common';
import { imageSize } from 'image-size';
import sharp from 'sharp';
import {
  ImageProcessor,
  type EncodedImage,
  type ImageSize,
} from '../../common/media/image-processor.port.js';

/**
 * `ImageProcessor` (ADR 019): `image-size` reads dimensions from header bytes (pure
 * JavaScript, no decoding); `sharp` (libvips) is used only to make variants.
 */
@Injectable()
export class SharpImageProcessor extends ImageProcessor {
  readSize(header: Uint8Array): ImageSize | null {
    try {
      const size = imageSize(header);
      if (!size.width || !size.height) return null;
      return {
        width: size.width,
        height: size.height,
        orientation: size.orientation ?? null,
      };
    } catch {
      // Unsupported, damaged, or the dimensions lie beyond the bytes given.
      return null;
    }
  }

  async toWebp(
    input: Uint8Array,
    options: { width: number; quality: number; maxPixels: number },
  ): Promise<EncodedImage> {
    const { data, info } = await sharp(input, {
      limitInputPixels: options.maxPixels,
      failOn: 'error',
    })
      // EXIF orientation applied, then dropped; sharp writes no metadata unless asked to.
      .autoOrient()
      .resize({ width: options.width, withoutEnlargement: true })
      .webp({ quality: options.quality })
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  }
}
