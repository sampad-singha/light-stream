import { DomainError } from '../../../common/errors/domain-error.js';
import type { BucketRole } from '../../../common/storage/storage.port.js';
import { ASSET_ID_PATTERN } from './ids.js';

/**
 * The service's object key layout (README §11), defined only here. Main never sees these keys.
 *
 *   originals/{assetId}/source
 *   outputs/{assetId}/v{profileVersion}/master.m3u8
 *   outputs/{assetId}/v{profileVersion}/{rendition}/index.m3u8 | init.mp4 | seg_{n}.m4s
 *   outputs/{assetId}/v{profileVersion}/{rendition}/video.mp4      (encoded rendition, Task 9)
 *   outputs/{assetId}/v{profileVersion}/audio/audio.m4a            (shared audio, Task 9)
 *   outputs/{assetId}/v{profileVersion}/poster.jpg
 *   outputs/{assetId}/v{profileVersion}/thumbs/{name}
 *   outputs/{assetId}/file/{safeFileName}
 *   outputs/{assetId}/images/{variant}.{ext}
 *
 * Every function validates its inputs, so no caller can build a key that escapes its prefix.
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
  /** The original upload, exactly as received. */
  original: (id: string) => originals(`originals/${assetId(id)}/source`),

  originalsPrefix: (id: string): ObjectPrefixRef => ({
    bucket: 'originals',
    prefix: `originals/${assetId(id)}/`,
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

  /** One rendition as encoded, before packaging (Task 10 cuts it into HLS segments). */
  renditionVideo: (id: string, version: number, rendition: string) =>
    outputs(`${renditionBase(id, version, rendition)}video.mp4`),
  /** The audio track every rendition shares, before packaging. */
  audioTrack: (id: string, version: number) =>
    outputs(`${videoBase(id, version)}audio/audio.m4a`),
  poster: (id: string, version: number) =>
    outputs(`${videoBase(id, version)}poster.jpg`),

  thumbnail: (id: string, version: number, fileName: string) =>
    outputs(
      `${videoBase(id, version)}thumbs/${name('thumbnail file', fileName, THUMB_FILE)}`,
    ),

  /** A document or plain file, served for download under a sanitised name. */
  documentFile: (id: string, fileName: string) =>
    outputs(`outputs/${assetId(id)}/file/${safeFileName(fileName)}`),

  imageVariant: (id: string, variant: string, extension: string) =>
    outputs(
      `outputs/${assetId(id)}/images/${name('image variant', variant)}.${name('extension', extension, EXTENSION)}`,
    ),
} as const;

/**
 * A storage- and URL-safe version of a user-supplied file name: no path, only
 * `[A-Za-z0-9._-]`, at most 100 characters before a lowercase extension. Never empty.
 */
export function safeFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? '';
  const ascii = base.normalize('NFKD').replace(/[̀-ͯ]/g, '');

  const dot = ascii.lastIndexOf('.');
  const rawStem = dot > 0 ? ascii.slice(0, dot) : ascii;
  const rawExt = dot > 0 ? ascii.slice(dot + 1) : '';

  const stem =
    rawStem
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/_{2,}/g, '_')
      .replace(/^[._-]+|[._-]+$/g, '')
      .slice(0, 100)
      .replace(/[._-]+$/g, '') || 'file';
  const ext = rawExt
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 10);

  return ext ? `${stem}.${ext}` : stem;
}
