/** The admin maintenance and queue views (ADR 026 §6), part of docs/openapi.json. */
import { z } from 'zod';
import { JOB_QUEUES } from '../../../../common/jobs/job-queue.port.js';
import { MAINTENANCE_JOB_NAMES } from '../../application/maintenance-catalog.js';

const timestamp = z.iso.datetime();

export const maintenanceJobParamSchema = z
  .string()
  .regex(/^[a-z][a-z-]{1,63}$/, 'must be a maintenance job name (kebab-case)')
  .describe(`One of: ${MAINTENANCE_JOB_NAMES.join(', ')}`);

export const runMaintenanceRequestSchema = z
  .strictObject({
    dryRun: z
      .boolean()
      .optional()
      .describe(
        'Only report what it would do (collect-unattached-assets, sweep-orphan-objects). Absent: the configured setting',
      ),
  })
  .meta({ id: 'RunMaintenanceRequest' });
export type RunMaintenanceRequest = z.infer<typeof runMaintenanceRequestSchema>;

export const runMaintenanceResponseSchema = z
  .object({
    job: z.enum(MAINTENANCE_JOB_NAMES),
    status: z.literal('queued'),
    dryRun: z
      .boolean()
      .nullable()
      .describe(
        'Whether the run only reports; null for jobs without a dry run',
      ),
  })
  .meta({ id: 'RunMaintenanceResponse' });
export type RunMaintenanceResponse = z.infer<
  typeof runMaintenanceResponseSchema
>;

export const maintenanceListResponseSchema = z
  .object({
    items: z.array(
      z
        .object({
          job: z.enum(MAINTENANCE_JOB_NAMES),
          scope: z
            .enum(['cluster', 'local'])
            .describe(
              'cluster: one instance at a time; local: every worker, no lease',
            ),
          intervalSeconds: z.number().int(),
          dryRunSupported: z.boolean(),
          dryRunByDefault: z.boolean().nullable(),
          lastStartedAt: timestamp.nullable(),
          lastFinishedAt: timestamp.nullable(),
          lastSucceededAt: timestamp.nullable(),
          lastResult: z
            .string()
            .nullable()
            .describe('The last run’s summary, or "failed: …"'),
          nextRunAt: timestamp
            .nullable()
            .describe('Last start + interval (each run varies by the jitter)'),
          lease: z
            .object({
              owner: z.string().nullable().describe('host:pid:id'),
              leasedUntil: timestamp,
            })
            .nullable()
            .describe('Set while the job runs'),
        })
        .meta({ id: 'MaintenanceJobStatus' }),
    ),
    nextCursor: z.null().describe('Always null: every job fits in one page'),
  })
  .meta({ id: 'MaintenanceJobList' });
export type MaintenanceListResponse = z.infer<
  typeof maintenanceListResponseSchema
>;

export const queueListResponseSchema = z
  .object({
    items: z.array(
      z
        .object({
          queue: z.enum(JOB_QUEUES),
          waiting: z.number().int(),
          active: z.number().int(),
          delayed: z.number().int(),
          failed: z
            .number()
            .int()
            .describe('Failed for good, still kept by the queue'),
          oldestWaitingSeconds: z
            .number()
            .describe('How long the oldest waiting job has waited (0: none)'),
        })
        .meta({ id: 'QueueStatus' }),
    ),
    nextCursor: z.null().describe('Always null: every queue fits in one page'),
  })
  .meta({ id: 'QueueList' });
export type QueueListResponse = z.infer<typeof queueListResponseSchema>;
