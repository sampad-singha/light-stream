import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../config/env.schema.js';
import type { UploadSettings } from '../application/uploads/upload-settings.js';

/** `UploadSettings` from the validated environment (see `src/config/env.schema.ts`). */
export function uploadSettingsFromEnv(
  config: ConfigService<Env, true>,
): UploadSettings {
  const get = <K extends keyof Env>(key: K): Env[K] =>
    config.get(key, { infer: true });
  return {
    policies: {
      video: {
        maxSizeBytes: get('UPLOAD_VIDEO_MAX_SIZE'),
        allowedContentTypes: get('UPLOAD_VIDEO_CONTENT_TYPES'),
      },
      document: {
        maxSizeBytes: get('UPLOAD_DOCUMENT_MAX_SIZE'),
        allowedContentTypes: get('UPLOAD_DOCUMENT_CONTENT_TYPES'),
      },
      image: {
        maxSizeBytes: get('UPLOAD_IMAGE_MAX_SIZE'),
        allowedContentTypes: get('UPLOAD_IMAGE_CONTENT_TYPES'),
      },
      file: {
        maxSizeBytes: get('UPLOAD_FILE_MAX_SIZE'),
        allowedContentTypes: get('UPLOAD_FILE_CONTENT_TYPES'),
      },
    },
    multipartThresholdBytes: get('UPLOAD_MULTIPART_THRESHOLD'),
    partSizeBytes: get('UPLOAD_PART_SIZE'),
    sessionTtlSeconds: get('UPLOAD_SESSION_TTL_SECONDS'),
    urlTtlSeconds: get('UPLOAD_URL_TTL_SECONDS'),
    expiryGraceSeconds: get('UPLOAD_EXPIRY_GRACE_SECONDS'),
  };
}
