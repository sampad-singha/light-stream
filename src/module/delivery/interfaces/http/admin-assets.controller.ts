import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ApiErrorResponses } from '../../../../common/http/error-response.schema.js';
import {
  RequireScope,
  SERVICE_SCOPES,
} from '../../../../common/http/require-scope.decorator.js';
import { BlockAsset } from '../../application/block-asset.js';
import {
  blockAssetRequestSchema,
  blockAssetResponseSchema,
  deliveryAssetIdSchema,
  type BlockAssetRequestBody,
  type BlockAssetResponseView,
} from './delivery-http.schemas.js';

/** Admin operations on assets at the edge. Every route needs `streaming:admin`. */
@ApiTags('admin')
@ApiBearerAuth('service-token')
@ApiErrorResponses(401, 403)
@RequireScope(SERVICE_SCOPES.admin)
@Controller({ path: 'admin/assets', version: '1' })
export class AdminAssetsController {
  constructor(private readonly blockAsset: BlockAsset) {}

  @Post(':assetId/block')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'blockAsset',
    summary:
      'Admin: refuse the asset at every edge within about a minute, whatever tokens are out (scope streaming:admin)',
  })
  @ApiOkResponse({ standardSchema: blockAssetResponseSchema })
  @ApiErrorResponses(
    400,
    { status: 404, description: 'ASSET_NOT_FOUND' },
    {
      status: 503,
      description: 'EDGE_DENY_LIST_NOT_CONFIGURED: no deny list here',
    },
  )
  async block(
    @Param('assetId', { schema: deliveryAssetIdSchema }) assetId: string,
    @Body({ schema: blockAssetRequestSchema }) body: BlockAssetRequestBody,
    @CurrentUser('subject') caller: string,
  ): Promise<BlockAssetResponseView> {
    const result = await this.blockAsset.execute({
      assetId,
      blockedBy: caller,
      ...(body.reason ? { reason: body.reason } : {}),
    });
    return {
      assetId: result.assetId,
      blockedUntil: result.blockedUntil.toISOString(),
    };
  }
}
