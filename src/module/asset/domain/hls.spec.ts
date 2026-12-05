import {
  buildMasterPlaylist,
  isRelativeUri,
  playlistUris,
  type MasterVariant,
} from './hls.js';

const variant = (
  name: string,
  width: number,
  height: number,
  peak: number,
): MasterVariant => ({
  uri: `${name}/index.m3u8`,
  width,
  height,
  frameRate: 25,
  codecs: 'avc1.64001f',
  peakBitrate: peak,
  averageBitrate: peak / 2,
});
const audio = {
  uri: 'audio/index.m3u8',
  codecs: 'mp4a.40.2',
  channels: 2,
  peakBitrate: 140_000,
  averageBitrate: 130_000,
};

describe('buildMasterPlaylist', () => {
  it('lists the renditions lowest first, with one shared audio group', () => {
    const master = buildMasterPlaylist({
      variants: [
        variant('720p', 1280, 720, 3_000_000),
        variant('360p', 640, 360, 800_000),
      ],
      audio,
    });

    expect(master).toBe(
      [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-INDEPENDENT-SEGMENTS',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Main",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="audio/index.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=940000,AVERAGE-BANDWIDTH=530000,CODECS="avc1.64001f,mp4a.40.2",RESOLUTION=640x360,FRAME-RATE=25.000,AUDIO="audio"',
        '360p/index.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=3140000,AVERAGE-BANDWIDTH=1630000,CODECS="avc1.64001f,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="audio"',
        '720p/index.m3u8',
        '',
      ].join('\n'),
    );
  });

  it('has no audio group, and video-only codecs, without audio', () => {
    const master = buildMasterPlaylist({
      variants: [variant('360p', 640, 360, 800_000)],
      audio: null,
    });

    expect(master).not.toContain('EXT-X-MEDIA');
    expect(master).not.toContain('AUDIO=');
    expect(master).toContain(
      'BANDWIDTH=800000,AVERAGE-BANDWIDTH=400000,CODECS="avc1.64001f",',
    );
  });

  it('never lists an audio-only variant', () => {
    const master = buildMasterPlaylist({
      variants: [variant('360p', 640, 360, 1)],
      audio,
    });

    expect(master.match(/#EXT-X-STREAM-INF/g)).toHaveLength(1);
  });

  it('refuses absolute URIs and an empty ladder', () => {
    expect(() =>
      buildMasterPlaylist({
        variants: [
          { ...variant('360p', 640, 360, 1), uri: 'https://cdn/x.m3u8' },
        ],
        audio: null,
      }),
    ).toThrow(/relative/);
    expect(() => buildMasterPlaylist({ variants: [], audio: null })).toThrow();
  });
});

describe('playlist URIs', () => {
  it('finds line URIs and URI attributes', () => {
    const text = [
      '#EXTM3U',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXTINF:6.0,',
      'seg_0.m4s',
      '#EXT-X-MEDIA:TYPE=AUDIO,URI="audio/index.m3u8"',
    ].join('\n');

    expect(playlistUris(text)).toEqual([
      'init.mp4',
      'seg_0.m4s',
      'audio/index.m3u8',
    ]);
  });

  it.each([
    ['seg_0.m4s', true],
    ['720p/index.m3u8', true],
    ['sheet_000.jpg#xywh=0,0,160,90', true],
    ['/outputs/x/seg_0.m4s', false],
    ['https://cdn.example/seg_0.m4s', false],
    ['s3://bucket/seg', false],
  ])('%s relative: %s', (uri, relative) => {
    expect(isRelativeUri(uri)).toBe(relative);
  });
});
