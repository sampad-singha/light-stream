import sharp from 'sharp';
import { SharpImageProcessor } from './sharp-image-processor.js';

const processor = new SharpImageProcessor();
const solid = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#3a6' } });

describe('SharpImageProcessor', () => {
  describe('readSize (header only)', () => {
    it('reads PNG, JPEG and WebP dimensions from the first bytes', async () => {
      for (const image of [
        await solid(640, 480).png().toBuffer(),
        await solid(640, 480).jpeg().toBuffer(),
        await solid(640, 480).webp().toBuffer(),
      ]) {
        expect(processor.readSize(image.subarray(0, 4096))).toEqual({
          width: 640,
          height: 480,
          orientation: null,
        });
      }
    });

    it('reports the EXIF orientation', async () => {
      const turned = await solid(400, 200)
        .jpeg()
        .withMetadata({ orientation: 6 })
        .toBuffer();

      expect(processor.readSize(turned)).toEqual({
        width: 400,
        height: 200,
        orientation: 6,
      });
    });

    it('returns null for bytes that are not an image header', () => {
      expect(processor.readSize(Buffer.from('%PDF-1.7'))).toBeNull();
      expect(processor.readSize(new Uint8Array(0))).toBeNull();
    });
  });

  describe('toWebp', () => {
    it('resizes to the width, as WebP, keeping the aspect ratio', async () => {
      const result = await processor.toWebp(
        await solid(1000, 500).png().toBuffer(),
        {
          width: 320,
          quality: 80,
          maxPixels: 50_000_000,
        },
      );

      expect(result).toMatchObject({ width: 320, height: 160 });
      expect((await sharp(result.data).metadata()).format).toBe('webp');
    });

    it('never upscales', async () => {
      const result = await processor.toWebp(
        await solid(200, 100).png().toBuffer(),
        {
          width: 640,
          quality: 80,
          maxPixels: 50_000_000,
        },
      );

      expect(result).toMatchObject({ width: 200, height: 100 });
    });

    it('applies the EXIF orientation, then strips every metadata block', async () => {
      const withExif = await solid(400, 200)
        .jpeg()
        .withMetadata({
          orientation: 6,
          exif: { IFD0: { Artist: 'someone', Copyright: 'x' } },
        })
        .toBuffer();
      expect((await sharp(withExif).metadata()).exif).toBeDefined();

      const result = await processor.toWebp(withExif, {
        width: 100,
        quality: 80,
        maxPixels: 50_000_000,
      });
      const meta = await sharp(result.data).metadata();

      expect(result).toMatchObject({ width: 100, height: 200 }); // turned upright
      expect(meta.exif).toBeUndefined();
      expect(meta.icc).toBeUndefined();
      expect(meta.orientation).toBeUndefined();
    });

    it('refuses an image over the pixel limit', async () => {
      await expect(
        processor.toWebp(await solid(100, 100).png().toBuffer(), {
          width: 50,
          quality: 80,
          maxPixels: 5_000,
        }),
      ).rejects.toThrow(/pixel limit/i);
    });
  });
});
