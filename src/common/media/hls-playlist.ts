/** Reading HLS media playlists (ADR 021): ours, as the packager wrote them. */

/** A media playlist's init segment and segments, in order. */
export function parseMediaPlaylist(text: string): {
  map: string | null;
  segments: { uri: string; durationSeconds: number }[];
} {
  let map: string | null = null;
  let duration: number | null = null;
  const segments: { uri: string; durationSeconds: number }[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-MAP:')) {
      map = /URI="([^"]+)"/.exec(line)?.[1] ?? null;
    } else if (line.startsWith('#EXTINF:')) {
      duration = Number.parseFloat(line.slice('#EXTINF:'.length));
    } else if (line && !line.startsWith('#') && duration !== null) {
      segments.push({ uri: line, durationSeconds: duration });
      duration = null;
    }
  }
  return { map, segments };
}

/** Where each segment starts, in seconds from the start of the track. */
export function segmentStarts(
  segments: readonly { durationSeconds: number }[],
): number[] {
  const starts: number[] = [];
  let t = 0;
  for (const segment of segments) {
    starts.push(t);
    t += segment.durationSeconds;
  }
  return starts;
}
