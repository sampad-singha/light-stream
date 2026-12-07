/**
 * A minimal HLS player for the E2E suite: reads the master playlist through the edge, then one
 * rendition and the audio (playlists, init segments, every media segment), as hls.js would.
 * When the edge answers 403 it asks `renew` for a fresh playback URL (the LMS calling Main,
 * which calls Streaming) and continues from the same segment: README §12, "a token expires
 * mid-video".
 */
export interface PlayOptions {
  /** Called on a 403; returns a fresh master playlist URL. */
  renew?: () => Promise<string>;
  /** Waits before fetching media segment `index` (a viewer pausing). */
  beforeSegment?: (index: number) => Promise<void>;
  /** Which variant (in master order); default the first. */
  variant?: number;
}

export interface PlayReport {
  variants: string[];
  audio: boolean;
  /** Media segments fetched (video and audio), all 200. */
  segments: number;
  bytes: number;
  /** 403 answers seen, with the edge's reason. */
  forbidden: string[];
  renewals: number;
}

export async function play(
  masterUrl: string,
  options: PlayOptions = {},
): Promise<PlayReport> {
  const report: PlayReport = {
    variants: [],
    audio: false,
    segments: 0,
    bytes: 0,
    forbidden: [],
    renewals: 0,
  };
  // Everything is relative to the master playlist's folder, which holds the token.
  let base = new URL('.', masterUrl);

  async function get(path: string): Promise<Buffer> {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(new URL(path, base), {
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status === 403 && options.renew && attempt === 0) {
        const { error } = (await response.json()) as { error: string };
        report.forbidden.push(error);
        base = new URL('.', await options.renew());
        report.renewals += 1;
        continue;
      }
      if (!response.ok) {
        throw new Error(
          `GET ${path}: ${response.status} ${await response.text()}`,
        );
      }
      return Buffer.from(await response.arrayBuffer());
    }
  }

  const master = (await get('master.m3u8')).toString('utf8');
  report.variants = uris(master);
  const audioUri = /#EXT-X-MEDIA:TYPE=AUDIO[^\n]*URI="([^"]+)"/.exec(
    master,
  )?.[1];
  const variant = report.variants[options.variant ?? 0];
  if (!variant)
    throw new Error(`No variant in the master playlist:\n${master}`);

  let index = 0;
  for (const playlistPath of [variant, ...(audioUri ? [audioUri] : [])]) {
    const folder = playlistPath.slice(0, playlistPath.lastIndexOf('/') + 1);
    const playlist = (await get(playlistPath)).toString('utf8');
    const init = /#EXT-X-MAP:URI="([^"]+)"/.exec(playlist)?.[1];
    if (init) report.bytes += (await get(folder + init)).length;
    for (const segment of uris(playlist)) {
      if (playlistPath === variant) await options.beforeSegment?.(index++);
      const bytes = await get(folder + segment);
      if (bytes.length === 0) throw new Error(`Empty segment ${segment}`);
      report.segments += 1;
      report.bytes += bytes.length;
    }
    if (playlistPath === audioUri) report.audio = true;
  }
  return report;
}

/** The URI lines of a playlist (not tags, not blank). */
function uris(playlist: string): string[] {
  return playlist
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}
