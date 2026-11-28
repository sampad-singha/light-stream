import { Global, Module } from '@nestjs/common';
import { StoragePort } from '../../common/storage/storage.port.js';
import { S3StorageService } from './s3-storage.service.js';

/**
 * Object storage. One S3-compatible adapter serves R2, S3 and MinIO; the provider is chosen
 * by configuration (endpoint, region, credentials, path style), not by code (ADR 011).
 */
@Global()
@Module({
  providers: [
    S3StorageService,
    { provide: StoragePort, useExisting: S3StorageService },
  ],
  exports: [StoragePort],
})
export class StorageModule {}
