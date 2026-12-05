/**
 * Choosing a poster frame (ADR 021): 10 % into the video (at least 1 s), else 20 %, 30 %,
 * then 5 %, skipping near-black and flat frames. When all four fail, the first is used.
 */
export const POSTER_FRACTIONS = [0.1, 0.2, 0.3, 0.05] as const;
const MIN_SECONDS = 1;

/** The candidate times, in order, inside the video and without repeats. */
export function posterCandidateTimes(durationSeconds: number): number[] {
  const last = Math.max(0, durationSeconds - 0.1);
  const times = POSTER_FRACTIONS.map((fraction) =>
    Math.min(last, Math.max(MIN_SECONDS, fraction * durationSeconds)),
  ).map((t) => Math.round(t * 1000) / 1000);
  return [...new Set(times)];
}

export interface PosterThresholds {
  /** A frame darker than this mean brightness (0–255) is near-black. */
  blackLumaMax: number;
  /** A frame with less brightness spread than this is a flat colour. */
  flatStdevMax: number;
}

export function isUsablePoster(
  stats: { meanLuma: number; lumaStdev: number },
  thresholds: PosterThresholds,
): boolean {
  return (
    stats.meanLuma > thresholds.blackLumaMax &&
    stats.lumaStdev > thresholds.flatStdevMax
  );
}
