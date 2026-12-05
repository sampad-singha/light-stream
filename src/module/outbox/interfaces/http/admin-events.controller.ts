import { Body, Controller, HttpCode, Post } from '@nestjs/common';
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
import { ReplayEvents } from '../../application/replay-events.js';
import {
  replayEventsRequestSchema,
  replayEventsResponseSchema,
  type ReplayEventsRequest,
  type ReplayEventsResponse,
} from './admin-events.schemas.js';

/** Admin operations on outgoing webhook events. Every route needs `streaming:admin`. */
@ApiTags('admin')
@ApiBearerAuth('service-token')
@ApiErrorResponses(401, 403)
@RequireScope(SERVICE_SCOPES.admin)
@Controller({ path: 'admin/events', version: '1' })
export class AdminEventsController {
  constructor(private readonly replayEvents: ReplayEvents) {}

  @Post('replay')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'replayEvents',
    summary:
      'Admin: send dead (or sent) webhook events again, with the same eventId (scope streaming:admin)',
  })
  @ApiOkResponse({ standardSchema: replayEventsResponseSchema })
  @ApiErrorResponses({
    status: 422,
    description:
      'REPLAY_TOO_LARGE: more events match than one call may replay (WEBHOOK_REPLAY_MAX_EVENTS); narrow the filter',
  })
  @ApiErrorResponses({
    status: 400,
    description:
      'Invalid filter (VALIDATION_FAILED): an assetId or a from/to range is required',
  })
  async replay(
    @Body({ schema: replayEventsRequestSchema }) body: ReplayEventsRequest,
    @CurrentUser('subject') caller: string,
  ): Promise<ReplayEventsResponse> {
    return this.replayEvents.execute({
      filter: {
        ...(body.assetId === undefined ? {} : { assetId: body.assetId }),
        ...(body.from === undefined ? {} : { from: new Date(body.from) }),
        ...(body.to === undefined ? {} : { to: new Date(body.to) }),
        ...(body.eventType === undefined ? {} : { eventType: body.eventType }),
        statuses: body.status === 'any' ? ['dead', 'sent'] : [body.status],
      },
      dryRun: body.dryRun,
      requestedBy: caller,
    });
  }
}
