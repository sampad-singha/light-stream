import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../config/env.schema.js';
import type { PipelineSettings } from '../application/processing/pipeline-settings.js';
import { uploadSettingsFromEnv } from './upload-settings.from-env.js';

export function pipelineSettingsFromEnv(
  config: ConfigService<Env, true>,
): PipelineSettings {
  return {
    policies: uploadSettingsFromEnv(config).policies,
    headBytes: config.get('VALIDATION_HEAD_SIZE', { infer: true }),
    imageMaxPixels: config.get('IMAGE_MAX_PIXELS', { infer: true }),
    imageVariants: {
      enabled: config.get('IMAGE_VARIANTS_ENABLED', { infer: true }),
      widths: config.get('IMAGE_VARIANT_WIDTHS', { infer: true }),
      quality: config.get('IMAGE_VARIANT_QUALITY', { infer: true }),
    },
  };
}
