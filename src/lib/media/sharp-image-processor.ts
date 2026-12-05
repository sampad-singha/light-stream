import { Injectable } from '@nestjs/common';
import { imageSize } from 'image-size';
import sharp from 'sharp';
import {
  ImageProcessor,
  type EncodedImage,
  type FrameStats,
  type ImageSize,
} from '../../common/media/image-processor.port.js';

/**
 * `ImageProcessor` (ADRs 019, 021): `image-size` reads dimensions from header bytes (pure
 * JavaScript, no decoding); `sharp` (libvips) makes variants, posters and thumbnail sheets.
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

  async frameStats(image: Uint8Array): Promise<FrameStats> {
    const { channels } = await sharp(image).greyscale().stats();
    const luma = channels[0]!;
    return { meanLuma: luma.mean, lumaStdev: luma.stdev };
  }

  async toJpeg(
    image: Uint8Array,
    options: { maxWidth: number; quality: number },
  ): Promise<EncodedImage> {
    const { data, info } = await sharp(image)
      .resize({ width: options.maxWidth, withoutEnlargement: true })
      .jpeg({ quality: options.quality, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  }

  async tile(
    frames: readonly Uint8Array[],
    options: {
      columns: number;
      tileWidth: number;
      tileHeight: number;
      quality: number;
    },
  ): Promise<EncodedImage> {
    const columns = Math.min(options.columns, Math.max(1, frames.length));
    const rows = Math.max(1, Math.ceil(frames.length / options.columns));
    const width = columns * options.tileWidth;
    const height = rows * options.tileHeight;
    const tiles = await Promise.all(
      frames.map(async (frame, i) => ({
        // Every tile exactly the cell's size, so the WebVTT coordinates hold.
        input: await sharp(frame)
          .resize(options.tileWidth, options.tileHeight, { fit: 'fill' })
          .toBuffer(),
        left: (i % options.columns) * options.tileWidth,
        top: Math.floor(i / options.columns) * options.tileHeight,
      })),
    );
    const { data, info } = await sharp({
      create: { width, height, channels: 3, background: '#000' },
    })
      .composite(tiles)
      .jpeg({ quality: options.quality, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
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
