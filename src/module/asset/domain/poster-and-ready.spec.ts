import { fileReadyData } from './file-ready.js';
import { isUsablePoster, posterCandidateTimes } from './poster.js';
import { videoReadyData } from './video-ready.js';

describe('posterCandidateTimes', () => {
  it('tries 10 %, 20 %, 30 %, then 5 % of the duration', () => {
    expect(posterCandidateTimes(100)).toEqual([10, 20, 30, 5]);
  });

  it('never goes earlier than 1 s, nor past the end, and drops repeats', () => {
    expect(posterCandidateTimes(8)).toEqual([1, 1.6, 2.4]);
    expect(posterCandidateTimes(0.5)).toEqual([0.4]);
  });
});

describe('isUsablePoster', () => {
  const thresholds = { blackLumaMax: 20, flatStdevMax: 5 };

  it.each([
    ['a normal frame', { meanLuma: 110, lumaStdev: 45 }, true],
    ['a near-black frame', { meanLuma: 8, lumaStdev: 3 }, false],
    ['a dark but busy frame', { meanLuma: 15, lumaStdev: 30 }, false],
    ['a flat colour', { meanLuma: 120, lumaStdev: 1 }, false],
  ])('%s: %s', (_name, stats, usable) => {
    expect(isUsablePoster(stats, thresholds)).toBe(usable);
  });
});

describe('videoReadyData', () => {
  const metadata = {
    durationSeconds: 125.4,
    width: 1920,
    height: 1080,
    audioTrack: true,
    renditions: [
      {
        name: '1080p',
        width: 1920,
        height: 1080,
        averageBitrate: 4e6,
        peakBitrate: 5e6,
        frameRate: '25',
      },
      {
        name: '360p',
        width: 640,
        height: 360,
        averageBitrate: 6e5,
        peakBitrate: 8e5,
        frameRate: '25',
      },
    ],
  };

  it('carries duration, top size, profile, renditions and what exists, nothing else', () => {
    const data = videoReadyData({
      metadata,
      profileVersion: 1,
      outputKinds: [
        'hls_master',
        'hls_rendition',
        'poster',
        'thumbnail_sheet',
        'thumbnail_vtt',
      ],
    });

    expect(data).toEqual({
      durationSeconds: 125.4,
      width: 1920,
      height: 1080,
      profileVersion: 1,
      renditions: [
        {
          name: '1080p',
          width: 1920,
          height: 1080,
          averageBitrate: 4e6,
          peakBitrate: 5e6,
        },
        {
          name: '360p',
          width: 640,
          height: 360,
          averageBitrate: 6e5,
          peakBitrate: 8e5,
        },
      ],
      hasAudio: true,
      hasPoster: true,
      hasThumbnailStrip: true,
    });
  });

  it('reports what is missing', () => {
    expect(
      videoReadyData({
        metadata: { ...metadata, audioTrack: false },
        profileVersion: 1,
        outputKinds: ['hls_master'],
      }),
    ).toMatchObject({
      hasAudio: false,
      hasPoster: false,
      hasThumbnailStrip: false,
    });
  });

  it('refuses a video without renditions', () => {
    expect(() =>
      videoReadyData({ metadata: {}, profileVersion: 1, outputKinds: [] }),
    ).toThrow();
  });
});

describe('fileReadyData', () => {
  const published = (kind: string, metadata: Record<string, unknown>) =>
    ({ kind, metadata }) as Parameters<
      typeof fileReadyData
    >[0]['outputs'][number];

  it('reports a document’s real content type and size', () => {
    expect(
      fileReadyData({
        type: 'document',
        outputs: [
          published('document', {
            contentType: 'application/pdf',
            sizeBytes: 42,
          }),
        ],
      }),
    ).toEqual({ contentType: 'application/pdf', sizeBytes: 42 });
  });

  it('reports an image’s size and its variants, smallest first', () => {
    expect(
      fileReadyData({
        type: 'image',
        outputs: [
          published('image_original', {
            contentType: 'image/png',
            sizeBytes: 900,
            width: 2000,
            height: 1000,
          }),
          published('image_variant', {
            name: 'w1280',
            width: 1280,
            height: 640,
          }),
          // Rows written before the name was recorded: named from the width.
          published('image_variant', { width: 320, height: 160 }),
        ],
      }),
    ).toEqual({
      contentType: 'image/png',
      sizeBytes: 900,
      width: 2000,
      height: 1000,
      variants: [
        { name: 'w320', width: 320, height: 160 },
        { name: 'w1280', width: 1280, height: 640 },
      ],
    });
  });

  it('refuses a file that was never published', () => {
    expect(() => fileReadyData({ type: 'file', outputs: [] })).toThrow();
  });
});
