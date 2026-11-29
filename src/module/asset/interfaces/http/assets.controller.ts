import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiExtension,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ApiErrorResponses } from '../../../../common/http/error-response.schema.js';
import { notImplemented } from '../../../../common/http/not-implemented.js';
import { AssetQueries } from '../../application/asset-queries.js';
import {
  assetIdSchema,
  assetStatusResponseSchema,
  assetViewSchema,
  attachmentResponseSchema,
  batchGetAssetsRequestSchema,
  batchGetAssetsResponseSchema,
  deleteAssetQuerySchema,
  type AssetView,
  type BatchGetAssetsRequest,
  type BatchGetAssetsResponse,
} from './asset-http.schemas.js';
import { toAssetView } from './asset.presenter.js';

const PLANNED = { 'x-implementation-status': 'planned' } as const;

@ApiTags('assets')
@ApiBearerAuth('service-token')
@ApiErrorResponses(401)
@Controller({ path: 'assets', version: '1' })
export class AssetsController {
  constructor(private readonly queries: AssetQueries) {}

  @Post('batch-get')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'batchGetAssets',
    summary: 'Technical status of up to 100 assets (for Main’s reconciler)',
  })
  @ApiOkResponse({ standardSchema: batchGetAssetsResponseSchema })
  @ApiErrorResponses(400)
  async batchGet(
    @Body({ schema: batchGetAssetsRequestSchema }) body: BatchGetAssetsRequest,
  ): Promise<BatchGetAssetsResponse> {
    const { found, notFound } = await this.queries.getMany(body.assetIds);
    return { assets: found.map(toAssetView), notFound };
  }

  @Get(':assetId')
  @ApiOperation({
    operationId: 'getAsset',
    summary: 'Technical status, metadata and available outputs of one asset',
  })
  @ApiOkResponse({ standardSchema: assetViewSchema })
  @ApiErrorResponses(400, 404)
  async get(
    @Param('assetId', { schema: assetIdSchema }) assetId: string,
  ): Promise<AssetView> {
    return toAssetView(await this.queries.get(assetId));
  }

  @Post(':assetId/attach')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'attachAsset',
    summary: 'Record that an LMS record uses the asset (planned)',
  })
  @ApiExtension('x-implementation-status', PLANNED['x-implementation-status'])
  @ApiOkResponse({ standardSchema: attachmentResponseSchema })
  @ApiErrorResponses(400, 404, 501)
  attach(@Param('assetId', { schema: assetIdSchema }) _assetId: string): never {
    throw notImplemented('Attaching an asset');
  }

  @Post(':assetId/detach')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'detachAsset',
    summary: 'Record that an LMS record no longer uses the asset (planned)',
  })
  @ApiExtension('x-implementation-status', PLANNED['x-implementation-status'])
  @ApiOkResponse({ standardSchema: attachmentResponseSchema })
  @ApiErrorResponses(400, 404, 501)
  detach(@Param('assetId', { schema: assetIdSchema }) _assetId: string): never {
    throw notImplemented('Detaching an asset');
  }

  @Delete(':assetId')
  @HttpCode(202)
  @ApiOperation({
    operationId: 'deleteAsset',
    summary:
      'Delete the asset and every stored object (planned; idempotent, 202)',
  })
  @ApiExtension('x-implementation-status', PLANNED['x-implementation-status'])
  @ApiAcceptedResponse({ standardSchema: assetStatusResponseSchema })
  @ApiErrorResponses(400, 404, 409, 501)
  delete(
    @Param('assetId', { schema: assetIdSchema }) _assetId: string,
    @Query('force', { schema: deleteAssetQuerySchema }) _force?: boolean,
  ): never {
    throw notImplemented('Deleting an asset');
  }

  @Post(':assetId/retry')
  @HttpCode(202)
  @ApiOperation({
    operationId: 'retryAsset',
    summary: 'Admin: re-queue a failed asset (planned)',
  })
  @ApiExtension('x-implementation-status', PLANNED['x-implementation-status'])
  @ApiAcceptedResponse({ standardSchema: assetStatusResponseSchema })
  @ApiErrorResponses(400, 404, 409, 501)
  retry(@Param('assetId', { schema: assetIdSchema }) _assetId: string): never {
    throw notImplemented('Retrying an asset');
  }
}
