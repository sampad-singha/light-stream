import type { AssetOutput } from './asset-output.js';
import type { AssetType } from './asset-status.js';

/** One resized copy of an image, as the `ready` event reports it. */
export interface ImageVariantFacts {
  /** The view path is `images/{name}.webp` (ADR 023). */
  name: string;
  width: number;
  height: number;
}

/**
 * What the `ready` event tells Main about a document, file or image (ADR 023): the real
 * content type (for the download name's extension) and size; for images also the size and
 * the variants, which Main needs to build view URLs. Facts only: never a storage key or URL.
 */
export interface FileReadyData {
  contentType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  variants?: ImageVariantFacts[];
}

const DELIVERED_KINDS = new Set(['document', 'file', 'image_original']);

/** A variant's name (`w640`): recorded with it, or derived from its width for older rows. */
export function variantName(
  metadata: Readonly<Record<string, unknown>>,
): string {
  return typeof metadata.name === 'string'
    ? metadata.name
    : `w${String(metadata.width)}`;
}

export function fileReadyData(input: {
  type: Exclude<AssetType, 'video'>;
  outputs: readonly Pick<AssetOutput, 'kind' | 'metadata'>[];
}): FileReadyData {
  const delivered = input.outputs.find((o) => DELIVERED_KINDS.has(o.kind));
  if (!delivered) {
    throw new Error('A file is ready only once it is published');
  }
  const facts = {
    contentType: String(delivered.metadata.contentType),
    sizeBytes: Number(delivered.metadata.sizeBytes),
  };
  if (input.type !== 'image') return facts;

  const variants = input.outputs
    .filter((o) => o.kind === 'image_variant')
    .map((o) => ({
      name: variantName(o.metadata),
      width: Number(o.metadata.width),
      height: Number(o.metadata.height),
    }))
    .sort((a, b) => a.width - b.width);
  return {
    ...facts,
    width: Number(delivered.metadata.width),
    height: Number(delivered.metadata.height),
    variants,
  };
}
