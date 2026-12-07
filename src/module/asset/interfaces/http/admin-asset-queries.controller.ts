import { Controller, Get, Param, Query } from '@nestjs/common';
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
import { AssetAdminQueries } from '../../application/asset-admin-queries.js';
import type {
  AssetHistory,
  AssetSummary,
} from '../../application/ports/asset-admin.read-model.js';
import type { AssetStatus, AssetType } from '../../domain/asset-status.js';
import {
  adminAssetHistoryResponseSchema,
  adminAssetListQuery,
  adminAssetListResponseSchema,
  adminHistoryQuery,
  type AdminAssetHistoryResponse,
  type AdminAssetListResponse,
} from './admin-assets.schemas.js';
import { assetIdSchema } from './asset-http.schemas.js';

/** Read-only admin views of assets (ADR 026 §6). Every route needs `streaming:admin`. */
@ApiTags('admin')
@ApiBearerAuth('service-token')
@ApiErrorResponses(401, 403)
@RequireScope(SERVICE_SCOPES.admin)
@Controller({ path: 'admin/assets', version: '1' })
export class AdminAssetQueriesController {
  constructor(private readonly queries: AssetAdminQueries) {}

  @Get()
  @ApiOperation({
    operationId: 'adminListAssets',
    summary:
      'Admin: assets newest first, filtered by status, type or errorCode, e.g. ?status=failed&errorCode=PROCESSING_LOST (scope streaming:admin)',
  })
  @ApiOkResponse({ standardSchema: adminAssetListResponseSchema })
  @ApiErrorResponses(400)
  async list(
    @Query('limit', { schema: adminAssetListQuery.limit }) limit: number,
    @Query('status', { schema: adminAssetListQuery.status })
    status?: AssetStatus,
    @Query('type', { schema: adminAssetListQuery.type }) type?: AssetType,
    @Query('errorCode', { schema: adminAssetListQuery.errorCode })
    errorCode?: string,
    @Query('cursor', { schema: adminAssetListQuery.cursor }) cursor?: string,
  ): Promise<AdminAssetListResponse> {
    const items = await this.queries.list({
      limit,
      ...(status === undefined ? {} : { status }),
      ...(type === undefined ? {} : { type }),
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(cursor === undefined ? {} : { beforeId: cursor }),
    });
    return {
      items: items.map(presentSummary),
      nextCursor: nextCursor(items, limit),
    };
  }

  @Get(':assetId/history')
  @ApiOperation({
    operationId: 'adminAssetHistory',
    summary:
      'Admin: one asset’s processing jobs (steps with times, attempts, errors, video tasks), references and webhook events with their delivery state (scope streaming:admin)',
  })
  @ApiOkResponse({ standardSchema: adminAssetHistoryResponseSchema })
  @ApiErrorResponses(400, 404)
  async history(
    @Param('assetId', { schema: assetIdSchema }) assetId: string,
    @Query('limit', { schema: adminHistoryQuery.limit }) limit: number,
    @Query('cursor', { schema: adminHistoryQuery.cursor }) cursor?: string,
  ): Promise<AdminAssetHistoryResponse> {
    const history = await this.queries.history(assetId, {
      limit,
      ...(cursor === undefined ? {} : { beforeId: cursor }),
    });
    return presentHistory(history, limit);
  }
}

const iso = (date: Date) => date.toISOString();
const isoOrNull = (date: Date | null) => date?.toISOString() ?? null;

function presentSummary(asset: AssetSummary) {
  return {
    assetId: asset.id,
    type: asset.type,
    status: asset.status,
    version: asset.version,
    errorCode: asset.errorCode,
    referenceCount: asset.referenceCount,
    statusChangedAt: iso(asset.statusChangedAt),
    createdAt: iso(asset.createdAt),
    updatedAt: iso(asset.updatedAt),
  };
}

function presentHistory(
  history: AssetHistory,
  limit: number,
): AdminAssetHistoryResponse {
  return {
    asset: {
      ...presentSummary(history.asset),
      detectedContentType: history.asset.detectedContentType,
      profileVersion: history.asset.profileVersion,
      lastDetachedAt: isoOrNull(history.asset.lastDetachedAt),
    },
    jobs: history.jobs.map((job) => ({
      jobId: job.id,
      pipeline: job.pipeline,
      status: job.status,
      attempts: job.attempts,
      progress: job.progress,
      errorCode: job.errorCode,
      recoveryCount: job.recoveryCount,
      createdAt: iso(job.createdAt),
      startedAt: isoOrNull(job.startedAt),
      finishedAt: isoOrNull(job.finishedAt),
      updatedAt: iso(job.updatedAt),
      steps: job.steps.map((s) => ({
        step: s.step,
        startedAt: isoOrNull(s.startedAt),
        completedAt: iso(s.completedAt),
      })),
      tasks: job.tasks.map((t) => ({
        taskId: t.id,
        kind: t.kind,
        name: t.name,
        status: t.status,
        attempts: t.attempts,
        progress: t.progress,
        errorCode: t.errorCode,
        waitingForDiskSince: isoOrNull(t.waitingForDiskSince),
        startedAt: isoOrNull(t.startedAt),
        finishedAt: isoOrNull(t.finishedAt),
      })),
    })),
    nextCursor: nextCursor(history.jobs, limit),
    references: history.references.map((r) => ({
      refType: r.refType,
      refId: r.refId,
      createdAt: iso(r.createdAt),
    })),
    events: history.events.map((e) => ({
      eventId: e.id,
      eventType: e.eventType,
      assetVersion: e.assetVersion,
      status: e.status,
      attempts: e.attempts,
      occurredAt: iso(e.occurredAt),
      nextAttemptAt: iso(e.nextAttemptAt),
      sentAt: isoOrNull(e.sentAt),
      deadAt: isoOrNull(e.deadAt),
      lastStatusCode: e.lastStatusCode,
      lastError: e.lastError,
    })),
    eventCount: history.eventCount,
  };
}
