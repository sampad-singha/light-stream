import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../config/env.schema.js';
import type { PipelineSettings } from '../application/processing/pipeline-settings.js';
import { uploadSettingsFromEnv } from './upload-settings.from-env.js';

export function pipelineSettingsFromEnv(
  config: ConfigService<Env, true>,
): PipelineSettings {
  return {
    enabled: {
      video: config.get('PIPELINE_VIDEO_ENABLED', { infer: true }),
      document: config.get('PIPELINE_DOCUMENT_ENABLED', { infer: true }),
      image: config.get('PIPELINE_IMAGE_ENABLED', { infer: true }),
      file: config.get('PIPELINE_FILE_ENABLED', { infer: true }),
    },
    disabledRecheckMs: config.get('PIPELINE_DISABLED_RECHECK', { infer: true }),
    cancelCheckIntervalMs: config.get('PROCESSING_CANCEL_CHECK_INTERVAL', {
      infer: true,
    }),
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
