import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ApiErrorResponses } from '../../../../common/http/error-response.schema.js';
import { CreateDeliverySession } from '../../application/create-delivery-session.js';
import {
  downloadSessionRequestSchema,
  downloadSessionSchema,
  playbackSessionSchema,
  sessionRequestSchema,
  viewSessionSchema,
  type DownloadSessionRequestBody,
  type DownloadSessionView,
  type PlaybackSessionView,
  type SessionRequestBody,
  type ViewSessionView,
} from './delivery-http.schemas.js';

const ERRORS = [
  400,
  { status: 404, description: 'ASSET_NOT_FOUND' },
  { status: 409, description: 'ASSET_NOT_READY: delivery needs a ready asset' },
  {
    status: 422,
    description:
      'NOT_DELIVERABLE: nothing to deliver in this scope (e.g. playing a document, a video without a poster)',
  },
  {
    status: 503,
    description:
      'DELIVERY_NOT_CONFIGURED: no delivery base URL or signing key here',
  },
] as const;

/**
 * Fallback token issue (ADR 023 §9). Normally Main signs delivery tokens itself; these sign
 * with the same signer and return the full URL. They create nothing, so they answer 200.
 */
@ApiTags('delivery')
@ApiBearerAuth('service-token')
@ApiErrorResponses(401, 403)
@Controller({ version: '1' })
export class DeliverySessionsController {
  constructor(private readonly sessions: CreateDeliverySession) {}

  @Post('playback-sessions')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'createPlaybackSession',
    summary:
      'A signed play URL for a ready video (fallback; Main normally signs itself)',
  })
  @ApiOkResponse({ standardSchema: playbackSessionSchema })
  @ApiErrorResponses(...ERRORS)
  async playback(
    @Body({ schema: sessionRequestSchema }) body: SessionRequestBody,
  ): Promise<PlaybackSessionView> {
    const session = await this.sessions.playback(body);
    return { ...session, expiresAt: session.expiresAt.toISOString() };
  }

  @Post('view-sessions')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'createViewSession',
    summary:
      'Signed view URLs for a ready image (and its variants) or a video’s poster (fallback)',
  })
  @ApiOkResponse({ standardSchema: viewSessionSchema })
  @ApiErrorResponses(...ERRORS)
  async view(
    @Body({ schema: sessionRequestSchema }) body: SessionRequestBody,
  ): Promise<ViewSessionView> {
    const session = await this.sessions.view(body);
    return { ...session, expiresAt: session.expiresAt.toISOString() };
  }

  @Post('download-sessions')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'createDownloadSession',
    summary:
      'A signed download URL for a ready document, file or image (fallback)',
  })
  @ApiOkResponse({ standardSchema: downloadSessionSchema })
  @ApiErrorResponses(...ERRORS)
  async download(
    @Body({ schema: downloadSessionRequestSchema })
    body: DownloadSessionRequestBody,
  ): Promise<DownloadSessionView> {
    const session = await this.sessions.download(body);
    return { ...session, expiresAt: session.expiresAt.toISOString() };
  }
}
