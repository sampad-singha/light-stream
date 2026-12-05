/**
 * Delivery URLs (ADR 023 §2), as the edge verifier reads them:
 *
 *   /play/{assetId}/v{profileVersion}/{token}/master.m3u8
 *   /view/{assetId}/{token}/{file | images/{variant}.webp | v{n}/poster.jpg}
 *   /download/{assetId}/{token}/{fileName}
 *
 * Main builds the same URLs when it signs tokens itself.
 */
export const VIEW_FILES = {
  /** The image itself (the delivered file; the edge serves it inline only if it's an image). */
  image: 'file',
  variant: (name: string) => `images/${name}.webp`,
  poster: (profileVersion: number) => `v${profileVersion}/poster.jpg`,
} as const;

export function playBase(
  baseUrl: string,
  assetId: string,
  profileVersion: number,
  token: string,
): string {
  return `${trim(baseUrl)}/play/${assetId}/v${profileVersion}/${token}/`;
}

export function viewBase(
  baseUrl: string,
  assetId: string,
  token: string,
): string {
  return `${trim(baseUrl)}/view/${assetId}/${token}/`;
}

/** The name is the URL's last segment, encoded; the edge uses it only for Content-Disposition. */
export function downloadUrl(
  baseUrl: string,
  assetId: string,
  token: string,
  fileName: string,
): string {
  return `${trim(baseUrl)}/download/${assetId}/${token}/${encodeURIComponent(fileName)}`;
}

const trim = (url: string) => url.replace(/\/+$/, '');

/** Token lifetimes (ADR 023 §3), from `DELIVERY_*_TTL` config. */
export interface DeliveryLifetimes {
  readonly play: {
    readonly extraMs: number;
    readonly minMs: number;
    readonly maxMs: number;
  };
  readonly viewMs: number;
  readonly downloadMs: number;
}

/** A play token lives the video's duration plus a margin, within min and max. */
export function playLifetimeMs(
  durationSeconds: number | undefined,
  lifetimes: DeliveryLifetimes,
): number {
  const { extraMs, minMs, maxMs } = lifetimes.play;
  if (durationSeconds === undefined || !Number.isFinite(durationSeconds)) {
    return maxMs;
  }
  return Math.min(maxMs, Math.max(minMs, durationSeconds * 1000 + extraMs));
}
