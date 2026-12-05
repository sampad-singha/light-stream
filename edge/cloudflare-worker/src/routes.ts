import { ASSET_ID, type DeliveryScope } from './token.js';

/**
 * Delivery paths and the object each reads (ADR 023 §2):
 *
 *   /play/{assetId}/v{pv}/{token}/{path}        → outputs/{assetId}/v{pv}/{path}
 *   /view/{assetId}/{token}/{path}              → outputs/{assetId}/{path}
 *   /download/{assetId}/{token}/{fileName}      → outputs/{assetId}/file
 *
 * Each scope serves a fixed set of files; anything else is not a route (404). The cache key is
 * the path without the token (and without the download name), so every viewer shares it.
 */
export interface Route {
  scope: DeliveryScope;
  assetId: string;
  profileVersion?: number;
  token: string;
  objectKey: string;
  cacheKey: string;
  /** Download only: the name for Content-Disposition, decoded. */
  fileName?: string;
  /** `view` of the delivered file: served only if it is an image. */
  imageOnly?: boolean;
}

const NAME = '[a-z0-9][a-z0-9_-]{0,63}';
const VERSION = /^v([1-9][0-9]{0,5})$/;
/** HLS playlists and segments of a rendition or the audio, and the thumbnail strip. */
const PLAY_FILE = new RegExp(
  `^(master\\.m3u8|${NAME}/(index\\.m3u8|init\\.mp4|seg_(0|[1-9][0-9]{0,8})\\.m4s)|thumbs/${NAME}\\.(jpg|vtt))$`,
);
/** The delivered file (images only), image variants, a video's poster. */
const VIEW_FILE = new RegExp(
  `^(file|images/${NAME}\\.[a-z0-9]{1,10}|v[1-9][0-9]{0,5}/poster\\.jpg)$`,
);

export function parseRoute(pathname: string): Route | null {
  const segments = pathname.split('/');
  if (segments[0] !== '') return null;
  const [, scope, assetId] = segments;
  if (!assetId || !ASSET_ID.test(assetId)) return null;

  switch (scope) {
    case 'play': {
      const [, , , version, token, ...rest] = segments;
      const match = version ? VERSION.exec(version) : null;
      const path = rest.join('/');
      if (!match || !token || !PLAY_FILE.test(path)) return null;
      const profileVersion = Number(match[1]);
      return {
        scope,
        assetId,
        profileVersion,
        token,
        objectKey: `outputs/${assetId}/v${profileVersion}/${path}`,
        cacheKey: `/play/${assetId}/v${profileVersion}/${path}`,
      };
    }
    case 'view': {
      const [, , , token, ...rest] = segments;
      const path = rest.join('/');
      if (!token || !VIEW_FILE.test(path)) return null;
      return {
        scope,
        assetId,
        token,
        objectKey: `outputs/${assetId}/${path}`,
        cacheKey: `/view/${assetId}/${path}`,
        ...(path === 'file' ? { imageOnly: true } : {}),
      };
    }
    case 'download': {
      if (segments.length !== 5) return null;
      const [, , , token, encodedName] = segments;
      if (!token || !encodedName) return null;
      let fileName: string;
      try {
        fileName = decodeURIComponent(encodedName);
      } catch {
        return null;
      }
      return {
        scope,
        assetId,
        token,
        objectKey: `outputs/${assetId}/file`,
        cacheKey: `/download/${assetId}`,
        fileName,
      };
    }
    default:
      return null;
  }
}
