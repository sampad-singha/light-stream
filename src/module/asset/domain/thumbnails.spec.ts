import {
  buildThumbnailVtt,
  sheetCount,
  tileHeightFor,
  tilePosition,
  type ThumbnailLayout,
} from './thumbnails.js';

const layout: ThumbnailLayout = {
  intervalSeconds: 10,
  columns: 10,
  rows: 10,
  tileWidth: 160,
  tileHeight: 90,
};

describe('thumbnail layout', () => {
  it.each([
    [0, { sheet: 0, x: 0, y: 0 }],
    [9, { sheet: 0, x: 1440, y: 0 }],
    [10, { sheet: 0, x: 0, y: 90 }],
    [99, { sheet: 0, x: 1440, y: 810 }],
    [100, { sheet: 1, x: 0, y: 0 }],
    [123, { sheet: 1, x: 480, y: 180 }],
  ])('frame %i sits at %j', (index, position) => {
    expect(tilePosition(index, layout)).toEqual(position);
  });

  it('counts sheets, and sizes tiles by the aspect ratio, even', () => {
    expect([1, 100, 101, 250].map((n) => sheetCount(n, layout))).toEqual([
      1, 1, 2, 3,
    ]);
    expect(tileHeightFor(160, { width: 1920, height: 1080 })).toBe(90);
    expect(tileHeightFor(160, { width: 360, height: 640 })).toBe(284);
  });
});

describe('buildThumbnailVtt', () => {
  it('covers the whole duration with back-to-back cues pointing into the sheets', () => {
    const vtt = buildThumbnailVtt({ count: 3, durationSeconds: 25.5, layout });

    expect(vtt).toBe(
      [
        'WEBVTT',
        '',
        '00:00:00.000 --> 00:00:10.000',
        'sheet_000.jpg#xywh=0,0,160,90',
        '',
        '00:00:10.000 --> 00:00:20.000',
        'sheet_000.jpg#xywh=160,0,160,90',
        '',
        '00:00:20.000 --> 00:00:25.500',
        'sheet_000.jpg#xywh=320,0,160,90',
        '',
      ].join('\n'),
    );
  });

  it('moves to the next sheet after 100 frames, and formats hours', () => {
    const vtt = buildThumbnailVtt({
      count: 101,
      durationSeconds: 1005,
      layout,
    });

    expect(vtt).toContain(
      '00:16:30.000 --> 00:16:40.000\nsheet_000.jpg#xywh=1440,810,160,90',
    );
    expect(vtt).toContain(
      '00:16:40.000 --> 00:16:45.000\nsheet_001.jpg#xywh=0,0,160,90',
    );
    expect(
      buildThumbnailVtt({ count: 1, durationSeconds: 3725, layout }),
    ).toContain('00:00:00.000 --> 01:02:05.000');
  });
});
