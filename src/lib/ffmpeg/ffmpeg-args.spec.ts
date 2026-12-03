import type { VideoEncoding } from '../../common/media/transcoder.port.js';
import {
  PacketTally,
  audioArgs,
  parseProbe,
  rate,
  videoArgs,
  videoFilters,
} from './ffmpeg-transcoder.js';

const encoding: VideoEncoding = {
  width: 1280,
  height: 720,
  frameRate: '30',
  profile: 'high',
  pixelFormat: 'yuv420p',
  preset: 'veryfast',
  crf: 23,
  maxrateKbps: 3000,
  bufsizeKbps: 6000,
  keyframeIntervalSeconds: 2,
  toneMapFrom: null,
};

const valueAfter = (args: string[], flag: string) =>
  args[args.indexOf(flag) + 1];

describe('videoFilters', () => {
  it('makes constant frame rate, scales, squares pixels and ends at 8-bit 4:2:0', () => {
    expect(videoFilters(encoding)).toBe(
      'fps=30,scale=1280:720:flags=lanczos,setsar=1,format=yuv420p',
    );
  });

  it('tone-maps HDR to SDR BT.709 from the source colour, before the 8-bit format', () => {
    const filters = videoFilters({
      ...encoding,
      toneMapFrom: {
        transfer: 'smpte2084',
        primaries: 'bt2020',
        matrix: 'bt2020nc',
        range: 'tv',
      },
    });

    expect(filters).toBe(
      'fps=30,scale=1280:720:flags=lanczos,setsar=1,' +
        'zscale=tin=smpte2084:min=bt2020nc:pin=bt2020:rin=tv:t=linear:npl=100,' +
        'format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,' +
        'zscale=t=bt709:m=bt709:r=tv,format=yuv420p',
    );
  });
});

describe('videoArgs', () => {
  const args = videoArgs('in.mp4', 'out.mp4', encoding);

  it('encodes H.264 High with capped CRF', () => {
    expect(valueAfter(args, '-c:v')).toBe('libx264');
    expect(valueAfter(args, '-profile:v')).toBe('high');
    expect(valueAfter(args, '-preset')).toBe('veryfast');
    expect(valueAfter(args, '-crf')).toBe('23');
    expect(valueAfter(args, '-maxrate')).toBe('3000k');
    expect(valueAfter(args, '-bufsize')).toBe('6000k');
  });

  it('puts a keyframe exactly every 2 s, with no scene-cut keyframes', () => {
    expect(valueAfter(args, '-g')).toBe('60');
    expect(valueAfter(args, '-keyint_min')).toBe('60');
    expect(valueAfter(args, '-sc_threshold')).toBe('0');
    expect(valueAfter(args, '-force_key_frames')).toBe(
      'expr:gte(t,n_forced*2)',
    );
  });

  it('keeps the video only, at constant frame rate, reporting progress on stdout', () => {
    expect(valueAfter(args, '-map')).toBe('0:v:0');
    expect(args).toContain('-an');
    expect(valueAfter(args, '-fps_mode')).toBe('cfr');
    expect(valueAfter(args, '-progress')).toBe('pipe:1');
    expect(args.at(-1)).toBe('out.mp4');
  });

  it('sizes the keyframe interval in frames for fractional rates', () => {
    expect(
      valueAfter(
        videoArgs('i', 'o', { ...encoding, frameRate: '30000/1001' }),
        '-g',
      ),
    ).toBe('60');
    expect(
      valueAfter(videoArgs('i', 'o', { ...encoding, frameRate: '25' }), '-g'),
    ).toBe('50');
  });

  it('tags tone-mapped output as BT.709', () => {
    const toned = videoArgs('i', 'o', {
      ...encoding,
      toneMapFrom: {
        transfer: 'arib-std-b67',
        primaries: 'bt2020',
        matrix: 'bt2020nc',
        range: 'tv',
      },
    });

    expect(valueAfter(toned, '-x264-params')).toBe(
      'colorprim=bt709:transfer=bt709:colormatrix=bt709',
    );
    expect(args).not.toContain('-x264-params');
  });
});

describe('audioArgs', () => {
  it('encodes the first audio stream alone as AAC-LC stereo 48 kHz', () => {
    const args = audioArgs('in.mp4', 'out.m4a', {
      codec: 'aac',
      profile: 'aac_low',
      bitrateKbps: 128,
      channels: 2,
      sampleRate: 48_000,
    });

    expect(valueAfter(args, '-map')).toBe('0:a:0');
    expect(args).toContain('-vn');
    expect(valueAfter(args, '-profile:a')).toBe('aac_low');
    expect(valueAfter(args, '-b:a')).toBe('128k');
    expect(valueAfter(args, '-ac')).toBe('2');
    expect(valueAfter(args, '-ar')).toBe('48000');
  });
});

describe('PacketTally', () => {
  it('averages over the stream and finds the busiest window', () => {
    const tally = new PacketTally(6);
    // 12 s at 1 packet per second: 1000 bytes each, except a burst in the second window.
    for (let t = 0; t < 12; t++) {
      tally.add(`${t},1,${t >= 6 && t < 8 ? 4000 : 1000}`);
    }

    const result = tally.result();

    expect(result.averageBitrate).toBe(
      Math.round(((10 * 1000 + 2 * 4000) * 8) / 12),
    );
    expect(result.peakBitrate).toBe(
      Math.round(((4 * 1000 + 2 * 4000) * 8) / 6),
    );
    expect(result.windowSeconds).toBe(6);
  });

  it('counts a last, partial window by its real length', () => {
    const tally = new PacketTally(6);
    for (let t = 0; t < 6; t++) tally.add(`${t},1,1000`);
    tally.add('6,1,3000'); // 1 s into the second window

    expect(tally.result().peakBitrate).toBe(24_000);
  });

  it('handles packets out of order (B-frames) and ignores junk lines', () => {
    const tally = new PacketTally(6);
    tally.add('0.0,0.5,1000');
    tally.add('1.0,0.5,1000');
    tally.add('0.5,0.5,1000');
    tally.add('N/A,N/A,N/A');
    tally.add('');

    expect(tally.result().averageBitrate).toBe(Math.round((3000 * 8) / 1.5));
  });

  it('reports zero for an empty stream', () => {
    expect(new PacketTally(6).result()).toEqual({
      averageBitrate: 0,
      peakBitrate: 0,
      windowSeconds: 6,
    });
  });
});

describe('parseProbe: colour and pixels', () => {
  it('reads HDR tags, bit depth and non-square pixels', () => {
    const result = parseProbe(
      JSON.stringify({
        format: { duration: '3.0' },
        streams: [
          {
            codec_type: 'video',
            codec_name: 'hevc',
            width: 1440,
            height: 1080,
            avg_frame_rate: '24000/1001',
            pix_fmt: 'yuv420p10le',
            color_transfer: 'smpte2084',
            color_primaries: 'bt2020',
            color_space: 'bt2020nc',
            color_range: 'tv',
            sample_aspect_ratio: '4:3',
          },
        ],
      }),
    );

    expect(result.video).toMatchObject({
      frameRate: 23.976,
      frameRateRational: '24000/1001',
      bitDepth: 10,
      colorTransfer: 'smpte2084',
      colorPrimaries: 'bt2020',
      colorSpace: 'bt2020nc',
      colorRange: 'tv',
      sampleAspectRatio: 4 / 3,
    });
  });

  it('treats unknown colour tags as absent, and 8-bit formats as 8-bit', () => {
    const result = parseProbe(
      JSON.stringify({
        streams: [
          {
            codec_type: 'video',
            codec_name: 'h264',
            width: 4,
            height: 2,
            pix_fmt: 'yuv420p',
            color_transfer: 'unknown',
            sample_aspect_ratio: '0:1',
            duration: '2.5',
          },
        ],
      }),
    );

    expect(result.durationSeconds).toBe(2.5);
    expect(result.video).toMatchObject({
      bitDepth: 8,
      colorTransfer: null,
      sampleAspectRatio: 1,
    });
  });
});

describe('rate', () => {
  it.each([
    ['30', 30],
    ['30000/1001', 30000 / 1001],
    ['25/1', 25],
  ])('%s → %d', (text, value) => {
    expect(rate(text)).toBeCloseTo(value);
  });
});
