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

/** How a frame looks overall, for choosing a poster (ADR 021). */
export interface FrameStats {
  /** Mean brightness, 0–255. */
  meanLuma: number;
  /** Brightness spread, 0–127: near 0 for a flat, single-colour frame. */
  lumaStdev: number;
}

/**
 * Port: image work (ADRs 019, 021). Dimensions come from the header only; variants,
 * posters and thumbnail sheets decode.
 */
export abstract class ImageProcessor {
  /** Width and height from the header bytes, without decoding. `null` when unreadable. */
  abstract readSize(header: Uint8Array): ImageSize | null;

  /** Brightness statistics of a decoded frame (any format sharp reads). */
  abstract frameStats(image: Uint8Array): Promise<FrameStats>;

  /** A JPEG at most `maxWidth` wide (never upscaled), aspect kept, no metadata. */
  abstract toJpeg(
    image: Uint8Array,
    options: { maxWidth: number; quality: number },
  ): Promise<EncodedImage>;

  /**
   * Frames of one size laid out left to right, top to bottom, `columns` per row, as one
   * JPEG. The sheet has as many rows as the frames need.
   */
  abstract tile(
    frames: readonly Uint8Array[],
    options: {
      columns: number;
      tileWidth: number;
      tileHeight: number;
      quality: number;
    },
  ): Promise<EncodedImage>;

  /**
   * A WebP at most `width` wide: auto-rotated from its EXIF orientation, every metadata
   * block (EXIF, GPS, ICC…) dropped, never upscaled. Refuses inputs over `maxPixels`.
   */
  abstract toWebp(
    input: Uint8Array,
    options: { width: number; quality: number; maxPixels: number },
  ): Promise<EncodedImage>;
}
