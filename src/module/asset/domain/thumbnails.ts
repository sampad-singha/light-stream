/**
 * Thumbnail sheets and their WebVTT index (ADR 021): one frame every `intervalSeconds`,
 * tiled `columns` × `rows` per sheet. Cue `i` covers `[i × interval, (i + 1) × interval)`,
 * the last one ending at the video's end, so the cues cover the whole duration.
 */
export interface ThumbnailLayout {
  intervalSeconds: number;
  columns: number;
  rows: number;
  tileWidth: number;
  tileHeight: number;
}

/** Where frame `index` sits: which sheet, and its tile's top-left corner. */
export function tilePosition(
  index: number,
  layout: ThumbnailLayout,
): { sheet: number; x: number; y: number } {
  const perSheet = layout.columns * layout.rows;
  const within = index % perSheet;
  return {
    sheet: Math.floor(index / perSheet),
    x: (within % layout.columns) * layout.tileWidth,
    y: Math.floor(within / layout.columns) * layout.tileHeight,
  };
}

/** How many sheets `count` frames fill. */
export function sheetCount(count: number, layout: ThumbnailLayout): number {
  return Math.ceil(count / (layout.columns * layout.rows));
}

/** The sheet file names, `sheet_000.jpg`…, relative to the WebVTT file. */
export function sheetName(sheet: number): string {
  return `sheet_${String(sheet).padStart(3, '0')}.jpg`;
}

/** The tile height for frames of this aspect ratio, even. */
export function tileHeightFor(
  tileWidth: number,
  frame: { width: number; height: number },
): number {
  return Math.max(
    2,
    Math.round((tileWidth * frame.height) / frame.width / 2) * 2,
  );
}

export function buildThumbnailVtt(input: {
  count: number;
  durationSeconds: number;
  layout: ThumbnailLayout;
}): string {
  const { count, durationSeconds, layout } = input;
  const lines = ['WEBVTT', ''];
  for (let i = 0; i < count; i++) {
    const start = i * layout.intervalSeconds;
    const end =
      i === count - 1
        ? Math.max(durationSeconds, start + 0.001)
        : (i + 1) * layout.intervalSeconds;
    const { sheet, x, y } = tilePosition(i, layout);
    lines.push(
      `${timestamp(start)} --> ${timestamp(end)}`,
      `${sheetName(sheet)}#xywh=${x},${y},${layout.tileWidth},${layout.tileHeight}`,
      '',
    );
  }
  return lines.join('\n');
}

/** `HH:MM:SS.mmm`. */
function timestamp(seconds: number): string {
  const ms = Math.round(seconds * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const rest = ms % 1000;
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}.${pad(rest, 3)}`;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}
