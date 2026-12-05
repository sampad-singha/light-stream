/**
 * The HLS master playlist (ADR 021), written by our code from what the renditions measured,
 * never by the packager. Every URI is relative to the master, so the same files play from
 * any host, path or CDN (the delivery token sits in the path, Task 12).
 */
export interface MasterVariant {
  /** Relative: `720p/index.m3u8`. */
  uri: string;
  width: number;
  height: number;
  /** Frames per second. */
  frameRate: number;
  /** RFC 6381, video only: `avc1.64001f`. */
  codecs: string;
  /** Peak and average bits per second of the video alone. */
  peakBitrate: number;
  averageBitrate: number;
}

export interface MasterAudio {
  /** Relative: `audio/index.m3u8`. */
  uri: string;
  codecs: string;
  channels: number;
  peakBitrate: number;
  averageBitrate: number;
}

/** The one audio group every variant plays with. */
export const AUDIO_GROUP_ID = 'audio';

/**
 * A VOD master playlist: one variant per rendition, lowest bandwidth first, sharing one audio
 * group when there is audio. No audio-only variant: a player could switch to it on a poor
 * network and show a black picture.
 *
 * A variant's BANDWIDTH is the peak segment bitrate of everything it plays: its video plus
 * the audio. AVERAGE-BANDWIDTH likewise, from the averages.
 */
export function buildMasterPlaylist(input: {
  variants: readonly MasterVariant[];
  audio: MasterAudio | null;
}): string {
  if (input.variants.length === 0) {
    throw new Error('A master playlist needs at least one variant');
  }
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];
  const audio = input.audio;
  if (audio) {
    assertRelative(audio.uri);
    lines.push(
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="${AUDIO_GROUP_ID}",NAME="Main",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="${audio.channels}",URI="${audio.uri}"`,
    );
  }
  const variants = [...input.variants].sort(
    (a, b) => a.peakBitrate - b.peakBitrate,
  );
  for (const v of variants) {
    assertRelative(v.uri);
    const attributes = [
      `BANDWIDTH=${Math.round(v.peakBitrate + (audio?.peakBitrate ?? 0))}`,
      `AVERAGE-BANDWIDTH=${Math.round(v.averageBitrate + (audio?.averageBitrate ?? 0))}`,
      `CODECS="${audio ? `${v.codecs},${audio.codecs}` : v.codecs}"`,
      `RESOLUTION=${v.width}x${v.height}`,
      `FRAME-RATE=${v.frameRate.toFixed(3)}`,
      ...(audio ? [`AUDIO="${AUDIO_GROUP_ID}"`] : []),
    ];
    lines.push(`#EXT-X-STREAM-INF:${attributes.join(',')}`, v.uri);
  }
  return `${lines.join('\n')}\n`;
}

/** Every URI a playlist (master or media) or a WebVTT file names. */
export function playlistUris(text: string): string[] {
  const uris: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      for (const match of line.matchAll(/URI="([^"]+)"/g)) uris.push(match[1]!);
    } else {
      uris.push(line);
    }
  }
  return uris;
}

/** No scheme, no host, no root: resolved against the playlist's own location. */
export function isRelativeUri(uri: string): boolean {
  return !/^[a-z][a-z0-9+.-]*:/i.test(uri) && !uri.startsWith('/');
}

function assertRelative(uri: string): void {
  if (!isRelativeUri(uri)) {
    throw new Error(`Playlist URIs must be relative: ${uri}`);
  }
}
