import { DomainError } from '../errors/domain-error.js';

export interface MediaProbe {
  /** ffprobe's container name(s), e.g. `mov,mp4,m4a,3gp,3g2,mj2`. */
  formatName: string | null;
  durationSeconds: number | null;
  bitRate: number | null;
  /** The first video stream that isn't cover art. */
  video: {
    codec: string;
    /** As stored (coded), before rotation. */
    width: number;
    height: number;
    /** Frames per second, rounded to 3 decimals. */
    frameRate: number | null;
    /** The same, as a rational FFmpeg accepts back (`30000/1001`). */
    frameRateRational: string | null;
    /** Display rotation in degrees (0, 90, 180, 270). */
    rotation: number;
    /** Pixel width ÷ height; 1 for square pixels. */
    sampleAspectRatio: number;
    pixelFormat: string | null;
    bitDepth: number | null;
    /** Colour tags as ffprobe names them (`smpte2084`, `bt2020`, `bt2020nc`, `tv`…). */
    colorTransfer: string | null;
    colorPrimaries: string | null;
    colorSpace: string | null;
    colorRange: string | null;
  } | null;
  audio: {
    codec: string;
    channels: number | null;
    sampleRate: number | null;
  } | null;
}

/** HDR transfer characteristics: PQ (HDR10, Dolby Vision base) and HLG. */
export const HDR_TRANSFERS: readonly string[] = ['smpte2084', 'arib-std-b67'];

/** How to encode one H.264 rendition (ADR 020). */
export interface VideoEncoding {
  /** Output frame size, after rotation, both even. */
  width: number;
  height: number;
  /** Constant output frame rate, as a rational FFmpeg accepts (`25`, `30000/1001`). */
  frameRate: string;
  profile: 'high';
  pixelFormat: 'yuv420p';
  preset: string;
  crf: number;
  maxrateKbps: number;
  bufsizeKbps: number;
  /** A keyframe exactly every this many seconds, and nowhere else. */
  keyframeIntervalSeconds: number;
  /** The source's colour, to tone-map HDR to SDR from; null when no tone mapping is needed. */
  toneMapFrom: {
    transfer: string;
    primaries: string;
    matrix: string;
    range: string;
  } | null;
}

/** How to encode the shared audio track (ADR 020). */
export interface AudioEncoding {
  codec: 'aac';
  profile: 'aac_low';
  bitrateKbps: number;
  channels: number;
  sampleRate: number;
}

export interface EncodeRun {
  /** A local file. */
  source: string;
  output: string;
  /** The source's duration, to turn the tool's position into progress. */
  durationSeconds: number;
  signal: AbortSignal;
  /** 0–1, as the encoder moves through the source. */
  onProgress?: (fraction: number) => void;
}

/** The tool could read the input but not make sense of it: damaged, or not media at all. */
export class MediaUnreadableError extends Error {
  constructor(readonly detail: string) {
    super(`The media could not be read: ${detail}`);
    this.name = 'MediaUnreadableError';
  }
}

/**
 * The encoder showed no progress for too long and was killed. Transient: the attempt is
 * retried (ADR 020).
 */
export class TranscodeStalledError extends DomainError {
  readonly code = 'TRANSCODE_STALLED';

  constructor(readonly stallMs: number) {
    super(`The encoder made no progress for ${stallMs} ms and was stopped`);
  }
}

/**
 * Port: media tools (plan Tasks 9–10; ADRs 019–021). Every operation takes the job's abort
 * signal: a timeout or shutdown kills the tool.
 */
export abstract class TranscoderPort {
  /**
   * Container and stream metadata. `input` is a URL (a presigned GET: the tool reads only
   * what it needs, with range requests) or a local path. Throws `MediaUnreadableError` for
   * input it can't read; anything else (network, a missing tool) is a transient error.
   */
  abstract probe(input: string, signal: AbortSignal): Promise<MediaProbe>;

  /**
   * One H.264 rendition of the first video stream, video only, as MP4. Applies the
   * source's rotation. Throws `TranscodeStalledError` when the encoder stops progressing,
   * `MediaUnreadableError` when the source can't be decoded.
   */
  abstract encodeVideo(
    run: EncodeRun & { encoding: VideoEncoding },
  ): Promise<void>;

  /** The first audio stream, alone, as AAC in MP4. Same errors as `encodeVideo`. */
  abstract encodeAudio(
    run: EncodeRun & { encoding: AudioEncoding },
  ): Promise<void>;

  /** One frame, at full size, as an image (by the output's extension: `.png`). */
  abstract captureFrame(input: {
    source: string;
    atSeconds: number;
    output: string;
    signal: AbortSignal;
  }): Promise<void>;

  /**
   * The first frame, then one every `everySeconds`, scaled to `width`, as PNG files in
   * `outputDir`. Returns their paths in time order.
   */
  abstract captureFrames(input: {
    source: string;
    everySeconds: number;
    width: number;
    outputDir: string;
    signal: AbortSignal;
  }): Promise<string[]>;

  /** Resolves when the tools are installed, run, and have what encoding needs. */
  abstract checkHealth(): Promise<void>;
}
