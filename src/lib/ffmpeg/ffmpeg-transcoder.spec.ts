import { MediaUnreadableError } from '../../common/media/transcoder.port.js';
import { parseProbe } from './ffmpeg-transcoder.js';

const probe = (data: unknown) => parseProbe(JSON.stringify(data));

describe('parseProbe', () => {
  it('reads the container, the first real video stream and the first audio stream', () => {
    const result = probe({
      format: {
        format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
        duration: '12.480000',
        bit_rate: '850000',
      },
      streams: [
        {
          codec_type: 'video',
          codec_name: 'mjpeg',
          width: 300,
          height: 300,
          disposition: { attached_pic: 1 },
        },
        {
          codec_type: 'video',
          codec_name: 'h264',
          width: 1920,
          height: 1080,
          avg_frame_rate: '30000/1001',
        },
        {
          codec_type: 'audio',
          codec_name: 'aac',
          channels: 2,
          sample_rate: '48000',
        },
      ],
    });

    expect(result).toEqual({
      formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
      durationSeconds: 12.48,
      bitRate: 850000,
      video: {
        codec: 'h264',
        width: 1920,
        height: 1080,
        frameRate: 29.97,
        frameRateRational: '30000/1001',
        rotation: 0,
        sampleAspectRatio: 1,
        pixelFormat: null,
        bitDepth: null,
        colorTransfer: null,
        colorPrimaries: null,
        colorSpace: null,
        colorRange: null,
      },
      audio: { codec: 'aac', channels: 2, sampleRate: 48000 },
    });
  });

  it.each([
    [{ side_data_list: [{ rotation: -90 }] }, 270],
    [{ side_data_list: [{ rotation: 90 }] }, 90],
    [{ tags: { rotate: '180' } }, 180],
  ])('normalises the rotation %j to %i', (extra, rotation) => {
    const result = probe({
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          width: 4,
          height: 2,
          ...extra,
        },
      ],
    });

    expect(result.video?.rotation).toBe(rotation);
  });

  it('falls back to r_frame_rate, and leaves unknowns null', () => {
    const result = probe({
      format: {},
      streams: [
        {
          codec_type: 'video',
          codec_name: 'vp9',
          width: 4,
          height: 2,
          avg_frame_rate: '0/0',
          r_frame_rate: '25/1',
        },
      ],
    });

    expect(result).toMatchObject({
      formatName: null,
      durationSeconds: null,
      bitRate: null,
      video: { frameRate: 25 },
      audio: null,
    });
  });

  it('has no video for audio-only media', () => {
    expect(
      probe({ streams: [{ codec_type: 'audio', codec_name: 'mp3' }] }).video,
    ).toBeNull();
  });

  it('treats output that is not JSON as unreadable media', () => {
    expect(() => parseProbe('garbage')).toThrow(MediaUnreadableError);
  });
});
