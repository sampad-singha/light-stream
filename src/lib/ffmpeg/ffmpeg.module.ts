import { Global, Module } from '@nestjs/common';
import { TranscoderPort } from '../../common/media/transcoder.port.js';
import { FfmpegTranscoder } from './ffmpeg-transcoder.js';

/**
 * FFmpeg tools (ADR 019). Imported by `WorkerModule` only; the worker's readiness includes
 * an ffprobe check (`TranscoderHealthIndicator`).
 */
@Global()
@Module({
  providers: [{ provide: TranscoderPort, useClass: FfmpegTranscoder }],
  exports: [TranscoderPort],
})
export class FfmpegModule {}
