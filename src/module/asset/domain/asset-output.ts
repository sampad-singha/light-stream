export const ASSET_OUTPUT_KINDS = [
  'hls_master',
  'hls_rendition',
  'poster',
  /** A sheet of thumbnails for scrubbing (ADR 021). */
  'thumbnail_sheet',
  /** The WebVTT index into the sheets. */
  'thumbnail_vtt',
  'audio',
  'document',
  /** A generic file (`file` assets), served unchanged. */
  'file',
  /** The validated original image, served unchanged. */
  'image_original',
  'image_variant',
] as const;
export type AssetOutputKind = (typeof ASSET_OUTPUT_KINDS)[number];

/** Something generated from an asset. Stores the object key only, never a provider URL. */
export interface AssetOutput {
  id: string;
  assetId: string;
  kind: AssetOutputKind;
  objectKey: string;
  profileVersion: number | null;
  metadata: Readonly<Record<string, unknown>>;
  createdAt: Date;
}
