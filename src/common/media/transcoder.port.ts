export interface MediaProbe {
  /** ffprobe's container name(s), e.g. `mov,mp4,m4a,3gp,3g2,mj2`. */
  formatName: string | null;
  durationSeconds: number | null;
  bitRate: number | null;
  /** The first video stream that isn't cover art. */
  video: {
    codec: string;
    width: number;
    height: number;
    frameRate: number | null;
    /** Display rotation in degrees (0, 90, 180, 270). */
    rotation: number;
  } | null;
  audio: {
    codec: string;
    channels: number | null;
    sampleRate: number | null;
  } | null;
}

/** The tool could read the input but not make sense of it: damaged, or not media at all. */
export class MediaUnreadableError extends Error {
  constructor(readonly detail: string) {
    super(`The media could not be read: ${detail}`);
    this.name = 'MediaUnreadableError';
  }
}

/**
 * Port: media tools (plan Task 9; ADR 019). Task 8 needs only `probe`; transcoding,
 * audio extraction and frame capture join it in Tasks 9 and 10.
 */
export abstract class TranscoderPort {
  /**
   * Container and stream metadata. `input` is a URL (a presigned GET: the tool reads only
   * what it needs, with range requests) or a local path. Throws `MediaUnreadableError` for
   * input it can't read; anything else (network, a missing tool) is a transient error.
   */
  abstract probe(input: string, signal: AbortSignal): Promise<MediaProbe>;

  /** Resolves when the tools are installed and run. */
  abstract checkHealth(): Promise<void>;
}
