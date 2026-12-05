import { Module } from '@nestjs/common';
import { AssetOutputRepository } from './application/ports/asset-output.repository.js';
import { AssetReferenceRepository } from './application/ports/asset-reference.repository.js';
import { AssetRepository } from './application/ports/asset.repository.js';
import { ProcessingJobRepository } from './application/ports/processing-job.repository.js';
import { ProcessingTaskRepository } from './application/ports/processing-task.repository.js';
import { UploadSessionRepository } from './application/ports/upload-session.repository.js';
import { PrismaAssetOutputRepository } from './infrastructure/prisma-asset-output.repository.js';
import { PrismaAssetReferenceRepository } from './infrastructure/prisma-asset-reference.repository.js';
import { PrismaAssetRepository } from './infrastructure/prisma-asset.repository.js';
import { PrismaProcessingJobRepository } from './infrastructure/prisma-processing-job.repository.js';
import { PrismaProcessingTaskRepository } from './infrastructure/prisma-processing-task.repository.js';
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
    {
      provide: AssetReferenceRepository,
      useClass: PrismaAssetReferenceRepository,
    },
    {
      provide: ProcessingTaskRepository,
      useClass: PrismaProcessingTaskRepository,
    },
  ],
  exports: [
    AssetRepository,
    UploadSessionRepository,
    ProcessingJobRepository,
    AssetOutputRepository,
    AssetReferenceRepository,
    ProcessingTaskRepository,
  ],
})
export class AssetModule {}
