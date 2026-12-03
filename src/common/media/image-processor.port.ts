export interface ImageSize {
  /** As stored, before any EXIF rotation. */
  width: number;
  height: number;
  /** EXIF orientation (1–8), when the header has one. 5–8 mean width and height swap on display. */
  orientation: number | null;
}

export interface EncodedImage {
  data: Buffer;
  width: number;
  height: number;
}

/** Port: image work (ADR 019). Dimensions come from the header only; only variants decode. */
export abstract class ImageProcessor {
  /** Width and height from the header bytes, without decoding. `null` when unreadable. */
  abstract readSize(header: Uint8Array): ImageSize | null;

  /**
   * A WebP at most `width` wide: auto-rotated from its EXIF orientation, every metadata
   * block (EXIF, GPS, ICC…) dropped, never upscaled. Refuses inputs over `maxPixels`.
   */
  abstract toWebp(
    input: Uint8Array,
    options: { width: number; quality: number; maxPixels: number },
  ): Promise<EncodedImage>;
}
