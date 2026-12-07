import { Module } from '@nestjs/common';
import { AssetLifecycleModule } from './asset-lifecycle.module.js';
import { AssetModule } from './asset.module.js';
import { AssetAdminQueries } from './application/asset-admin-queries.js';
import { AssetQueries } from './application/asset-queries.js';
import { AssetAdminReadModel } from './application/ports/asset-admin.read-model.js';
import { PrismaAssetAdminReadModel } from './infrastructure/prisma-asset-admin.read-model.js';
import { AdminAssetQueriesController } from './interfaces/http/admin-asset-queries.controller.js';
import { AssetsController } from './interfaces/http/assets.controller.js';
import { UploadsController } from './interfaces/http/uploads.controller.js';
import { UploadModule } from './upload.module.js';

/**
 * The asset endpoints of the internal API. Imported by `ApiModule` only: the worker shares
 * `AssetModule` and `UploadModule` but must never serve these routes. Includes the read-only
 * admin views (ADR 026 §6).
 */
@Module({
  imports: [AssetModule, UploadModule, AssetLifecycleModule],
  controllers: [
    UploadsController,
    AssetsController,
    AdminAssetQueriesController,
  ],
  providers: [
    AssetQueries,
    AssetAdminQueries,
    { provide: AssetAdminReadModel, useClass: PrismaAssetAdminReadModel },
  ],
})
export class AssetHttpModule {}
