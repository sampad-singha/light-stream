import { Module } from '@nestjs/common';
import { AssetLifecycleModule } from './asset-lifecycle.module.js';
import { AssetModule } from './asset.module.js';
import { AssetQueries } from './application/asset-queries.js';
import { AssetsController } from './interfaces/http/assets.controller.js';
import { UploadsController } from './interfaces/http/uploads.controller.js';
import { UploadModule } from './upload.module.js';

/**
 * The asset endpoints of the internal API. Imported by `ApiModule` only: the worker shares
 * `AssetModule` and `UploadModule` but must never serve these routes.
 */
@Module({
  imports: [AssetModule, UploadModule, AssetLifecycleModule],
  controllers: [UploadsController, AssetsController],
  providers: [AssetQueries],
})
export class AssetHttpModule {}
