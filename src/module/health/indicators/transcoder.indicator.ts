import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HealthIndicatorService } from '@nestjs/terminus';
import { TranscoderPort } from '../../../common/media/transcoder.port.js';
import type { Env } from '../../../config/env.schema.js';

/**
 * FFmpeg for the worker's readiness (ADRs 019, 020): the tools run, with zimg, libx264 and
 * aac. `TranscoderPort` exists only in the worker (`FfmpegModule`), so in the api this
 * indicator doesn't apply.
 */
@Injectable()
export class TranscoderHealthIndicator {
  constructor(
    private readonly indicators: HealthIndicatorService,
    private readonly config: ConfigService<Env, true>,
    @Optional() private readonly transcoder?: TranscoderPort,
  ) {}

  get applies(): boolean {
    return this.transcoder !== undefined;
  }

  isHealthy(key: string) {
    return this.indicators
      .check(key)
      .attempt(async () => {
        await this.transcoder?.checkHealth();
      })
      .withTimeout(this.config.get('HEALTH_CHECK_TIMEOUT_MS', { infer: true }));
  }
}
