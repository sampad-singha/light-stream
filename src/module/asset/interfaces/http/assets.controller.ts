import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ApiError } from '../../../../common/http/api-error.js';
import { ApiErrorResponses } from '../../../../common/http/error-response.schema.js';
import {
  RequireScope,
  SERVICE_SCOPES,
} from '../../../../common/http/require-scope.decorator.js';
import { AssetQueries } from '../../application/asset-queries.js';
import {
  AttachAsset,
  DetachAsset,
} from '../../application/lifecycle/attachments.js';
import { RequestAssetDeletion } from '../../application/lifecycle/request-asset-deletion.js';
import { RetryAsset } from '../../application/lifecycle/retry-asset.js';
import type { ServicePrincipal } from '../../../service-auth/domain/service-principal.js';
import {
  assetIdSchema,
  assetStatusResponseSchema,
  assetViewSchema,
  attachmentRequestSchema,
  attachmentResponseSchema,
  batchGetAssetsRequestSchema,
  batchGetAssetsResponseSchema,
  deleteAssetQuerySchema,
  type AssetStatusResponse,
  type AssetView,
  type AttachmentRequest,
  type AttachmentResponse,
  type BatchGetAssetsRequest,
  type BatchGetAssetsResponse,
} from './asset-http.schemas.js';
import { toAssetView } from './asset.presenter.js';

@ApiTags('assets')
@ApiBearerAuth('service-token')
@ApiErrorResponses(401, 403)
@Controller({ path: 'assets', version: '1' })
export class AssetsController {
  constructor(
    private readonly queries: AssetQueries,
    private readonly attachAsset: AttachAsset,
    private readonly detachAsset: DetachAsset,
    private readonly requestDeletion: RequestAssetDeletion,
    private readonly retryAsset: RetryAsset,
  ) {}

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
    summary:
      'Record that one of Main’s records uses the asset (idempotent per record)',
  })
  @ApiOkResponse({ standardSchema: attachmentResponseSchema })
  @ApiErrorResponses(400, 404, {
    status: 409,
    description: 'ASSET_DELETED: the asset is being deleted or is gone',
  })
  attach(
    @Param('assetId', { schema: assetIdSchema }) assetId: string,
    @Body({ schema: attachmentRequestSchema }) body: AttachmentRequest,
  ): Promise<AttachmentResponse> {
    return this.attachAsset.execute({ assetId, ...body });
  }

  @Post(':assetId/detach')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'detachAsset',
    summary:
      'Record that one of Main’s records no longer uses the asset (idempotent per record)',
  })
  @ApiOkResponse({ standardSchema: attachmentResponseSchema })
  @ApiErrorResponses(400, 404)
  detach(
    @Param('assetId', { schema: assetIdSchema }) assetId: string,
    @Body({ schema: attachmentRequestSchema }) body: AttachmentRequest,
  ): Promise<AttachmentResponse> {
    return this.detachAsset.execute({ assetId, ...body });
  }

  @Delete(':assetId')
  @HttpCode(202)
  @ApiOperation({
    operationId: 'deleteAsset',
    summary:
      'Delete the asset and every stored object (idempotent, 202). An attached asset needs force=true and the streaming:admin scope',
  })
  @ApiAcceptedResponse({ standardSchema: assetStatusResponseSchema })
  @ApiErrorResponses(400, 404, {
    status: 409,
    description:
      'ASSET_ATTACHED: Main’s records still use it; detach them, or delete with force',
  })
  async delete(
    @Param('assetId', { schema: assetIdSchema }) assetId: string,
    @CurrentUser() caller: ServicePrincipal,
    @Query('force', { schema: deleteAssetQuerySchema }) force?: boolean,
  ): Promise<AssetStatusResponse> {
    if (force && !caller.scopes.includes(SERVICE_SCOPES.admin)) {
      throw new ApiError(
        HttpStatus.FORBIDDEN,
        'INSUFFICIENT_SCOPE',
        'Deleting with force needs the streaming:admin scope',
        { requiredScopes: [SERVICE_SCOPES.admin] },
      );
    }
    return this.requestDeletion.execute({
      assetId,
      force: force === true,
      requestedBy: caller.subject,
    });
  }

  @Post(':assetId/retry')
  @HttpCode(202)
  @RequireScope(SERVICE_SCOPES.admin)
  @ApiOperation({
    operationId: 'retryAsset',
    summary:
      'Admin: process a failed asset again, from the start (scope streaming:admin)',
  })
  @ApiAcceptedResponse({ standardSchema: assetStatusResponseSchema })
  @ApiErrorResponses(400, 404, {
    status: 409,
    description: 'ASSET_NOT_FAILED: only a failed asset can be retried',
  })
  retry(
    @Param('assetId', { schema: assetIdSchema }) assetId: string,
    @CurrentUser() caller: ServicePrincipal,
  ): Promise<AssetStatusResponse> {
    return this.retryAsset.execute({ assetId, requestedBy: caller.subject });
  }
}
