import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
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
import { MaintenanceAdmin } from '../../application/maintenance-admin.js';
import {
  maintenanceJobParamSchema,
  maintenanceListResponseSchema,
  queueListResponseSchema,
  runMaintenanceRequestSchema,
  runMaintenanceResponseSchema,
  type MaintenanceListResponse,
  type QueueListResponse,
  type RunMaintenanceRequest,
  type RunMaintenanceResponse,
} from './admin-maintenance.schemas.js';

/**
 * Maintenance jobs and queues for operators (ADR 026 §6). Every route needs
 * `streaming:admin`. Nothing here runs SQL or Redis commands given by the caller.
 */
@ApiTags('admin')
@ApiBearerAuth('service-token')
@ApiErrorResponses(401, 403)
@RequireScope(SERVICE_SCOPES.admin)
@Controller({ path: 'admin', version: '1' })
export class AdminMaintenanceController {
  constructor(private readonly admin: MaintenanceAdmin) {}

  @Get('maintenance')
  @ApiOperation({
    operationId: 'adminListMaintenanceJobs',
    summary:
      'Admin: each maintenance job’s last start, finish, success and result, next run and current lease (scope streaming:admin)',
  })
  @ApiOkResponse({ standardSchema: maintenanceListResponseSchema })
  async maintenance(): Promise<MaintenanceListResponse> {
    const jobs = await this.admin.jobs();
    const iso = (date: Date | null | undefined) => date?.toISOString() ?? null;
    return {
      items: jobs.map((job) => ({
        job: job.name,
        scope: job.scope,
        intervalSeconds: Math.round(job.intervalMs / 1000),
        dryRunSupported: job.dryRunSupported,
        dryRunByDefault: job.dryRunByDefault ?? null,
        lastStartedAt: iso(job.lease?.lastStartedAt),
        lastFinishedAt: iso(job.lease?.lastFinishedAt),
        lastSucceededAt: iso(job.lease?.lastSucceededAt),
        lastResult: job.lease?.lastResult ?? null,
        nextRunAt: iso(job.nextRunAt),
        lease:
          job.lease?.held && job.lease.leasedUntil
            ? {
                owner: job.lease.owner,
                leasedUntil: job.lease.leasedUntil.toISOString(),
              }
            : null,
      })),
      nextCursor: null,
    };
  }

  @Post('maintenance/:job/run')
  @HttpCode(202)
  @ApiOperation({
    operationId: 'adminRunMaintenanceJob',
    summary:
      'Admin: run a maintenance job now, on a worker, through the same lease as its schedule (scope streaming:admin)',
  })
  @ApiAcceptedResponse({ standardSchema: runMaintenanceResponseSchema })
  @ApiErrorResponses(
    {
      status: 400,
      description:
        'VALIDATION_FAILED, or DRY_RUN_NOT_SUPPORTED: dryRun for a job without one',
    },
    { status: 404, description: 'MAINTENANCE_JOB_NOT_FOUND' },
    {
      status: 409,
      description:
        'MAINTENANCE_JOB_RUNNING: its lease is held, it is running now (details.leasedUntil)',
    },
  )
  async run(
    @Param('job', { schema: maintenanceJobParamSchema }) name: string,
    @Body({ schema: runMaintenanceRequestSchema }) body: RunMaintenanceRequest,
    @CurrentUser('subject') caller: string,
  ): Promise<RunMaintenanceResponse> {
    const { job, dryRun } = await this.admin.requestRun({
      name,
      requestedBy: caller,
      ...(body.dryRun === undefined ? {} : { dryRun: body.dryRun }),
    });
    return { job: job.name, status: 'queued', dryRun };
  }

  @Get('queues')
  @ApiOperation({
    operationId: 'adminListQueues',
    summary:
      'Admin: each job queue’s depth by state, oldest waiting job and failed count (scope streaming:admin)',
  })
  @ApiOkResponse({ standardSchema: queueListResponseSchema })
  @ApiErrorResponses({
    status: 503,
    description: 'QUEUE_UNAVAILABLE: Redis could not be reached',
  })
  async queues(): Promise<QueueListResponse> {
    const now = Date.now();
    const stats = await this.admin.queues().catch(() => {
      throw new ApiError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'QUEUE_UNAVAILABLE',
        'The job queue (Redis) could not be reached',
      );
    });
    return {
      items: stats.map((q) => ({
        queue: q.queue,
        waiting: q.waiting,
        active: q.active,
        delayed: q.delayed,
        failed: q.failed,
        oldestWaitingSeconds: q.oldestWaitingSince
          ? Math.max(0, now - q.oldestWaitingSince.getTime()) / 1000
          : 0,
      })),
      nextCursor: null,
    };
  }
}
