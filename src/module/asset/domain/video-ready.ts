import type { AssetOutputKind } from './asset-output.js';

/** One rendition as recorded in the asset's metadata (Task 9). */
export interface RenditionFacts {
  name: string;
  width: number;
  height: number;
  averageBitrate: number;
  peakBitrate: number;
}

/**
 * What the `ready` event tells Main about a video (ADR 021). Facts only: never a storage key
 * or URL. Main builds playback URLs from the asset id (Task 12).
 */
export interface VideoReadyData {
  durationSeconds: number;
  /** Of the top rendition. */
  width: number;
  height: number;
  profileVersion: number;
  renditions: RenditionFacts[];
  hasAudio: boolean;
  hasPoster: boolean;
  hasThumbnailStrip: boolean;
}

export function videoReadyData(input: {
  metadata: Readonly<Record<string, unknown>>;
  profileVersion: number | null;
  outputKinds: readonly AssetOutputKind[];
}): VideoReadyData {
  const renditions = Array.isArray(input.metadata.renditions)
    ? (input.metadata.renditions as RenditionFacts[]).map((r) => ({
        name: r.name,
        width: r.width,
        height: r.height,
        averageBitrate: r.averageBitrate,
        peakBitrate: r.peakBitrate,
      }))
    : [];
  if (renditions.length === 0 || input.profileVersion === null) {
    throw new Error(
      'A video is ready only with renditions and a profile version',
    );
  }
  const top = renditions.reduce((a, b) =>
    a.width * a.height >= b.width * b.height ? a : b,
  );
  return {
    durationSeconds: Number(input.metadata.durationSeconds),
    width: top.width,
    height: top.height,
    profileVersion: input.profileVersion,
    renditions,
    hasAudio: input.metadata.audioTrack === true,
    hasPoster: input.outputKinds.includes('poster'),
    hasThumbnailStrip: input.outputKinds.includes('thumbnail_vtt'),
  };
}
