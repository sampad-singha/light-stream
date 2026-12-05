export interface HlsSegment {
  name: string;
  durationSeconds: number;
  sizeBytes: number;
}

/** One track cut into an HLS VOD rendition (ADR 021). */
export interface PackagedTrack {
  /** Every file written, the playlist last: upload in this order. */
  files: readonly { name: string; path: string; contentType: string }[];
  /** The rendition playlist's file name (`index.m3u8`). */
  playlist: string;
  segments: readonly HlsSegment[];
  durationSeconds: number;
  /** RFC 6381 codec string for the master playlist: `avc1.64001f`, `mp4a.40.2`. */
  codecs: string;
  /** Bits per second over all media segments: the master's AVERAGE-BANDWIDTH. */
  averageBitrate: number;
  /**
   * The highest segment's bits per second: the master's BANDWIDTH. A last segment shorter
   * than half the target is left out, so a short tail can't inflate it.
   */
  peakBitrate: number;
}

/**
 * Port: packaging encoded tracks for delivery (ADR 021). The default adapter is FFmpeg; a
 * dedicated packager (Shaka Packager) can replace it, e.g. for DRM, without re-encoding:
 * packaging works from encoded tracks.
 */
export abstract class PackagerPort {
  /**
   * Cuts one encoded track (MP4) into an HLS VOD rendition in `outputDir`: fMP4 segments of
   * `segmentSeconds` at its keyframes, an init segment, and a playlist whose URIs are all
   * relative.
   */
  abstract packageHls(input: {
    source: string;
    outputDir: string;
    segmentSeconds: number;
    kind: 'video' | 'audio';
    signal: AbortSignal;
  }): Promise<PackagedTrack>;
}
