import { Global, Module } from '@nestjs/common';
import { PackagerPort } from '../../common/media/packager.port.js';
import { TranscoderPort } from '../../common/media/transcoder.port.js';
import { FfmpegPackager } from './ffmpeg-packager.js';
import { FfmpegTranscoder } from './ffmpeg-transcoder.js';

/**
 * FFmpeg tools: probing and encoding (ADRs 019, 020), HLS packaging (ADR 021). Imported by
 * `WorkerModule` only; the worker's readiness includes an FFmpeg check
 * (`TranscoderHealthIndicator`).
 */
@Global()
@Module({
  providers: [
    { provide: TranscoderPort, useClass: FfmpegTranscoder },
    { provide: PackagerPort, useClass: FfmpegPackager },
  ],
  exports: [TranscoderPort, PackagerPort],
})
export class FfmpegModule {}
