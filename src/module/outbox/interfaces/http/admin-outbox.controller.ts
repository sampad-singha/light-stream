import { Controller, Get, Query } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ApiErrorResponses } from '../../../../common/http/error-response.schema.js';
import { nextCursor } from '../../../../common/http/pagination.js';
import {
  RequireScope,
  SERVICE_SCOPES,
} from '../../../../common/http/require-scope.decorator.js';
import { OutboxStore } from '../../application/outbox-store.port.js';
import type { OutboxStatus } from '../../domain/outbox-event.js';
import {
  adminOutboxQuery,
  adminOutboxResponseSchema,
  type AdminOutboxResponse,
} from './admin-events.schemas.js';

/** The outbox as operators see it (ADR 026 §6). Every route needs `streaming:admin`. */
@ApiTags('admin')
@ApiBearerAuth('service-token')
@ApiErrorResponses(401, 403)
@RequireScope(SERVICE_SCOPES.admin)
@Controller({ path: 'admin/outbox', version: '1' })
export class AdminOutboxController {
  constructor(private readonly store: OutboxStore) {}

  @Get()
  @ApiOperation({
    operationId: 'adminListOutboxEvents',
    summary:
      'Admin: webhook events newest first with their delivery state, e.g. ?status=dead (scope streaming:admin). Replay them with POST /admin/events/replay',
  })
  @ApiOkResponse({ standardSchema: adminOutboxResponseSchema })
  @ApiErrorResponses(400)
  async list(
    @Query('limit', { schema: adminOutboxQuery.limit }) limit: number,
    @Query('status', { schema: adminOutboxQuery.status })
    status?: OutboxStatus,
    @Query('eventType', { schema: adminOutboxQuery.eventType })
    eventType?: string,
    @Query('assetId', { schema: adminOutboxQuery.assetId }) assetId?: string,
    @Query('cursor', { schema: adminOutboxQuery.cursor }) cursor?: string,
  ): Promise<AdminOutboxResponse> {
    const events = await this.store.list({
      limit,
      ...(status === undefined ? {} : { status }),
      ...(eventType === undefined ? {} : { eventType }),
      ...(assetId === undefined ? {} : { assetId }),
      ...(cursor === undefined ? {} : { beforeId: cursor }),
    });
    return {
      items: events.map((e) => ({
        eventId: e.id,
        eventType: e.eventType,
        assetId: e.assetId,
        assetVersion: e.assetVersion,
        status: e.status,
        attempts: e.attempts,
        occurredAt: e.occurredAt.toISOString(),
        createdAt: e.createdAt.toISOString(),
        deliveryStartedAt: e.deliveryStartedAt.toISOString(),
        nextAttemptAt: e.nextAttemptAt.toISOString(),
        sentAt: e.sentAt?.toISOString() ?? null,
        deadAt: e.deadAt?.toISOString() ?? null,
        lastStatusCode: e.lastStatusCode,
        lastError: e.lastError,
        correlationId: e.correlationId,
      })),
      nextCursor: nextCursor(events, limit),
    };
  }
}
