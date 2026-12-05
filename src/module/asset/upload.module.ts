import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { AssetModule } from './asset.module.js';
import { ProcessingModule } from './processing.module.js';
import { CompleteUpload } from './application/uploads/complete-upload.js';
import { ConfirmUpload } from './application/uploads/confirm-upload.js';
import { CreateUpload } from './application/uploads/create-upload.js';
import { ExpireUploadSessions } from './application/uploads/expire-upload-sessions.js';
import { UploadSettings } from './application/uploads/upload-settings.js';
import { UploadStorage } from './application/uploads/upload-storage.js';
import { UploadUrls } from './application/uploads/upload-urls.js';
import { uploadSettingsFromEnv } from './infrastructure/upload-settings.from-env.js';

/**
 * Upload sessions (ADR 016): direct-to-storage instructions, completion and expiry. Usable
 * by both runtimes; the api serves the endpoints, and the worker will run `ConfirmUpload`
 * for object events (Task 6) and `ExpireUploadSessions` on a schedule (Task 14).
 */
@Module({
  imports: [AssetModule, ProcessingModule],
  providers: [
    {
      provide: UploadSettings,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        uploadSettingsFromEnv(config),
    },
    UploadStorage,
    CreateUpload,
    UploadUrls,
    ConfirmUpload,
    CompleteUpload,
    ExpireUploadSessions,
  ],
  exports: [
    UploadSettings,
    CreateUpload,
    UploadUrls,
    ConfirmUpload,
    CompleteUpload,
    ExpireUploadSessions,
  ],
})
export class UploadModule {}
