import { DomainError } from '../../../common/errors/domain-error.js';
import type { BucketRole } from '../../../common/storage/storage.port.js';
import { ASSET_TYPES, type AssetType } from './asset-status.js';
import { ASSET_ID_PATTERN } from './ids.js';

/**
 * The service's object key layout (README §11), defined only here. Main never sees these keys.
 *
 *   originals/{assetType}/{assetId}/source            (the type first: lifecycle rules by prefix)
 *   outputs/{assetId}/v{profileVersion}/master.m3u8
 *   outputs/{assetId}/v{profileVersion}/{rendition}/index.m3u8 | init.mp4 | seg_{n}.m4s
 *   outputs/{assetId}/v{profileVersion}/audio/index.m3u8 | init.mp4 | seg_{n}.m4s  (shared audio)
 *   outputs/{assetId}/v{profileVersion}/poster.jpg
 *   outputs/{assetId}/v{profileVersion}/thumbs/{name}
 *   outputs/{assetId}/file                      (the delivered file: document, file or image)
 *   outputs/{assetId}/images/{variant}.{ext}
 *
 * Every function validates its inputs, so no caller can build a key that escapes its prefix.
 * The edge verifier maps delivery paths to these keys (ADR 023); the shared vectors in
 * docs/delivery-token-vectors.json tie its mapping to these functions.
 */

export class InvalidObjectKeyError extends DomainError {
  readonly code = 'INVALID_OBJECT_KEY';
}

export interface ObjectKeyRef {
  bucket: BucketRole;
  key: string;
}

export interface ObjectPrefixRef {
  bucket: BucketRole;
  /** Always ends in `/`. */
  prefix: string;
}

/** Rendition, variant and thumbnail names: lowercase, URL-safe, no dots or slashes. */
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const EXTENSION = /^[a-z0-9]{1,10}$/;
const THUMB_FILE = /^[a-z0-9][a-z0-9_-]{0,63}\.[a-z0-9]{1,10}$/;

function assetId(id: string): string {
  if (!ASSET_ID_PATTERN.test(id))
    throw new InvalidObjectKeyError(`Invalid asset id: ${id}`);
  return id;
}

function assetType(type: AssetType): AssetType {
  if (!ASSET_TYPES.includes(type)) {
    throw new InvalidObjectKeyError(`Invalid asset type: ${String(type)}`);
  }
  return type;
}

function profileVersion(version: number): number {
  if (!Number.isInteger(version) || version < 1) {
    throw new InvalidObjectKeyError(`Invalid profile version: ${version}`);
  }
  return version;
}

function name(kind: string, value: string, pattern = NAME): string {
  if (!pattern.test(value))
    throw new InvalidObjectKeyError(`Invalid ${kind}: ${value}`);
  return value;
}

function originals(key: string): ObjectKeyRef {
  return { bucket: 'originals', key };
}

function outputs(key: string): ObjectKeyRef {
  return { bucket: 'outputs', key };
}

const videoBase = (id: string, version: number) =>
  `outputs/${assetId(id)}/v${profileVersion(version)}/`;

const renditionBase = (id: string, version: number, rendition: string) =>
  `${videoBase(id, version)}${name('rendition', rendition)}/`;

export const ObjectKeys = {
  /**
   * The original upload, exactly as received. Under its type, so storage lifecycle rules can
   * treat video originals apart (ADR 024). The upload session records the key it was
   * uploaded to; read the original from there (`UploadSession.objectKey`), since originals
   * uploaded before Task 13 lie at `originals/{assetId}/source`.
   */
  original: (type: AssetType, id: string) =>
    originals(`originals/${assetType(type)}/${assetId(id)}/source`),

  originalsPrefix: (type: AssetType, id: string): ObjectPrefixRef => ({
    bucket: 'originals',
    prefix: `originals/${assetType(type)}/${assetId(id)}/`,
  }),

  outputsPrefix: (id: string): ObjectPrefixRef => ({
    bucket: 'outputs',
    prefix: `outputs/${assetId(id)}/`,
  }),

  /** Everything one encoding profile version produced for a video. */
  videoOutputsPrefix: (id: string, version: number): ObjectPrefixRef => ({
    bucket: 'outputs',
    prefix: videoBase(id, version),
  }),

  hlsMaster: (id: string, version: number) =>
    outputs(`${videoBase(id, version)}master.m3u8`),

  hlsRenditionPlaylist: (id: string, version: number, rendition: string) =>
    outputs(`${renditionBase(id, version, rendition)}index.m3u8`),

  hlsInitSegment: (id: string, version: number, rendition: string) =>
    outputs(`${renditionBase(id, version, rendition)}init.mp4`),

  hlsSegment: (
    id: string,
    version: number,
    rendition: string,
    index: number,
  ) => {
    if (!Number.isInteger(index) || index < 0) {
      throw new InvalidObjectKeyError(`Invalid segment index: ${index}`);
    }
    return outputs(`${renditionBase(id, version, rendition)}seg_${index}.m4s`);
  },

  poster: (id: string, version: number) =>
    outputs(`${videoBase(id, version)}poster.jpg`),

  thumbnail: (id: string, version: number, fileName: string) =>
    outputs(
      `${videoBase(id, version)}thumbs/${name('thumbnail file', fileName, THUMB_FILE)}`,
    ),

  /**
   * The delivered file of a document, generic file or image: one fixed key per asset, so the
   * edge finds it from the asset id alone. The download name comes from the URL (ADR 023).
   */
  deliveredFile: (id: string) => outputs(`outputs/${assetId(id)}/file`),

  imageVariant: (id: string, variant: string, extension: string) =>
    outputs(
      `outputs/${assetId(id)}/images/${name('image variant', variant)}.${name('extension', extension, EXTENSION)}`,
    ),
} as const;
