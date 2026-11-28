import { Module } from '@nestjs/common';
import { AssetOutputRepository } from './application/ports/asset-output.repository.js';
import { AssetRepository } from './application/ports/asset.repository.js';
import { ProcessingJobRepository } from './application/ports/processing-job.repository.js';
import { UploadSessionRepository } from './application/ports/upload-session.repository.js';
import { PrismaAssetOutputRepository } from './infrastructure/prisma-asset-output.repository.js';
import { PrismaAssetRepository } from './infrastructure/prisma-asset.repository.js';
import { PrismaProcessingJobRepository } from './infrastructure/prisma-processing-job.repository.js';
import { PrismaUploadSessionRepository } from './infrastructure/prisma-upload-session.repository.js';

/** Asset aggregates and their repositories. Consumers inject the ports, never the Prisma classes. */
@Module({
  providers: [
    { provide: AssetRepository, useClass: PrismaAssetRepository },
    {
      provide: UploadSessionRepository,
      useClass: PrismaUploadSessionRepository,
    },
    {
      provide: ProcessingJobRepository,
      useClass: PrismaProcessingJobRepository,
    },
    { provide: AssetOutputRepository, useClass: PrismaAssetOutputRepository },
  ],
  exports: [
    AssetRepository,
    UploadSessionRepository,
    ProcessingJobRepository,
    AssetOutputRepository,
  ],
})
export class AssetModule {}
