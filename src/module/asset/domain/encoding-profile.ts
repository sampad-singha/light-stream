/**
 * Encoding profiles (plan Task 9, ADR 020). A profile is versioned: an asset records the
 * version it was encoded with, and its outputs live under `v{version}/`, so a later profile
 * never overwrites live files. Never change a profile that has shipped; add a new version.
 */
export interface EncodingProfile {
  version: number;
  video: {
    codec: 'h264';
    profile: 'high';
    pixelFormat: 'yuv420p';
    preset: string;
    crf: number;
    /** Source frame rate kept, capped at this. Output is constant frame rate. */
    maxFrameRate: number;
    keyframeIntervalSeconds: number;
    /** VBV buffer = maxrate × this. */
    bufsizeFactor: number;
  };
  /** Rungs by the frame's SHORT side, so portrait videos get the same ladder. */
  renditions: readonly {
    name: string;
    shortSide: number;
    maxrateKbps: number;
  }[];
  audio: {
    codec: 'aac';
    profile: 'aac_low';
    bitrateKbps: number;
    channels: number;
    sampleRate: number;
  };
  /** HLS segment length (Task 10): a multiple of the keyframe interval. */
  segmentSeconds: number;
}

/** A rendition to produce: the rung, sized for this source. */
export interface PlannedRendition {
  name: string;
  width: number;
  height: number;
  maxrateKbps: number;
  bufsizeKbps: number;
}

/** The source as it displays: rotation applied, non-square pixels stretched out. */
export interface DisplayedSource {
  width: number;
  height: number;
}

/**
 * The renditions for a source: every rung whose short side the source reaches, never
 * larger than the source, the aspect ratio kept, both sides even. A source smaller than
 * every rung gets a single rendition at its own size, named after its short side.
 */
export function planRenditions(
  profile: EncodingProfile,
  source: DisplayedSource,
): PlannedRendition[] {
  const short = Math.min(source.width, source.height);
  const rungs = profile.renditions.filter((r) => r.shortSide <= short);
  const chosen =
    rungs.length > 0
      ? rungs
      : [
          {
            name: `${even(short)}p`,
            shortSide: even(short),
            maxrateKbps: Math.min(
              ...profile.renditions.map((r) => r.maxrateKbps),
            ),
          },
        ];
  return chosen.map((rung) => {
    const landscape = source.width >= source.height;
    const long = even(
      (Math.max(source.width, source.height) * rung.shortSide) / short,
    );
    return {
      name: rung.name,
      width: landscape ? long : rung.shortSide,
      height: landscape ? rung.shortSide : long,
      maxrateKbps: rung.maxrateKbps,
      bufsizeKbps: rung.maxrateKbps * profile.video.bufsizeFactor,
    };
  });
}

/**
 * The output frame rate: the source's, capped (a 60 fps phone video becomes 30). Returned
 * as a rational FFmpeg accepts, keeping exact rates such as `30000/1001`.
 */
export function outputFrameRate(
  source: { frameRate: number | null; frameRateRational: string | null },
  max: number,
): string {
  if (
    !source.frameRate ||
    !source.frameRateRational ||
    source.frameRate > max
  ) {
    return String(max);
  }
  return source.frameRateRational;
}

/** The nearest even number, at least 2 (H.264 with 4:2:0 needs even sides). */
function even(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2);
}
