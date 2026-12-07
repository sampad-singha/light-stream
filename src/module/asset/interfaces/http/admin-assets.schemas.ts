/**
 * The admin asset views (ADR 026 §6), part of docs/openapi.json. Never a storage key or URL.
 */
import { z } from 'zod';
import {
  cursorQuerySchema,
  limitQuerySchema,
  nextCursorSchema,
} from '../../../../common/http/pagination.js';
import { ASSET_STATUSES, ASSET_TYPES } from '../../domain/asset-status.js';
import { ASSET_ID_PATTERN } from '../../domain/ids.js';
import { assetIdSchema } from './asset-http.schemas.js';

const JOB_ID_PATTERN = /^job_[0-9A-HJKMNP-TV-Z]{26}$/;
const timestamp = z.iso.datetime();
const jobStatus = z.enum(['queued', 'running', 'succeeded', 'failed']);

export const adminAssetListQuery = {
  status: z
    .enum(ASSET_STATUSES)
    .optional()
    .describe('Only assets in this status, e.g. failed'),
  type: z.enum(ASSET_TYPES).optional(),
  errorCode: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{1,63}$/, 'must be an error code (UPPER_SNAKE)')
    .optional()
    .describe('Only assets that failed with this errorCode'),
  limit: limitQuerySchema(50, 200),
  cursor: cursorQuerySchema(ASSET_ID_PATTERN, 'asset'),
};

export const adminHistoryQuery = {
  limit: limitQuerySchema(20, 100).describe(
    'Processing jobs per page, newest first (1-100, default 20)',
  ),
  cursor: cursorQuerySchema(JOB_ID_PATTERN, 'processing job'),
};

const assetSummarySchema = z.object({
  assetId: assetIdSchema,
  type: z.enum(ASSET_TYPES),
  status: z.enum(ASSET_STATUSES),
  version: z.number().int(),
  errorCode: z.string().nullable(),
  referenceCount: z.number().int(),
  statusChangedAt: timestamp,
  createdAt: timestamp,
  updatedAt: timestamp,
});

export const adminAssetListResponseSchema = z
  .object({
    items: z.array(assetSummarySchema.meta({ id: 'AdminAssetSummary' })),
    nextCursor: nextCursorSchema,
  })
  .meta({ id: 'AdminAssetList' });
export type AdminAssetListResponse = z.infer<
  typeof adminAssetListResponseSchema
>;

const stepSchema = z.object({
  step: z.string(),
  startedAt: timestamp
    .nullable()
    .describe('null for steps completed before step times were recorded'),
  completedAt: timestamp,
});

const taskSchema = z.object({
  taskId: z.string(),
  kind: z.enum(['rendition', 'audio']),
  name: z.string().describe('1080p, 720p…, or audio'),
  status: jobStatus,
  attempts: z.number().int(),
  progress: z.number().int(),
  errorCode: z.string().nullable(),
  waitingForDiskSince: timestamp.nullable(),
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
});

const jobSchema = z.object({
  jobId: z.string(),
  pipeline: z.enum(ASSET_TYPES),
  status: jobStatus,
  attempts: z.number().int(),
  progress: z.number().int(),
  errorCode: z.string().nullable(),
  recoveryCount: z
    .number()
    .int()
    .describe('How many lost jobs this one replaces (ADR 025)'),
  createdAt: timestamp,
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
  updatedAt: timestamp,
  steps: z.array(stepSchema).describe('Completed pipeline steps, in order'),
  tasks: z.array(taskSchema).describe('A video’s renditions and audio'),
});

const eventSchema = z.object({
  eventId: z.string(),
  eventType: z.string(),
  assetVersion: z.number().int(),
  status: z.enum(['pending', 'sent', 'dead']),
  attempts: z
    .number()
    .int()
    .describe('Attempts in the current delivery window'),
  occurredAt: timestamp,
  nextAttemptAt: timestamp,
  sentAt: timestamp.nullable(),
  deadAt: timestamp.nullable(),
  lastStatusCode: z.number().int().nullable(),
  lastError: z.string().nullable(),
});

export const adminAssetHistoryResponseSchema = z
  .object({
    asset: assetSummarySchema.extend({
      detectedContentType: z.string().nullable(),
      profileVersion: z.number().int().nullable(),
      lastDetachedAt: timestamp.nullable(),
    }),
    jobs: z
      .array(jobSchema)
      .describe('Processing jobs, newest first (one page)'),
    nextCursor: nextCursorSchema.describe(
      'Pass it as `cursor` for older jobs; null when there are none',
    ),
    references: z
      .array(
        z.object({
          refType: z.string(),
          refId: z.string(),
          createdAt: timestamp,
        }),
      )
      .describe(
        'The first 100 references, oldest first (referenceCount has them all)',
      ),
    events: z
      .array(eventSchema)
      .describe('The newest 100 webhook events, with their delivery state'),
    eventCount: z.number().int(),
  })
  .meta({ id: 'AdminAssetHistory' });
export type AdminAssetHistoryResponse = z.infer<
  typeof adminAssetHistoryResponseSchema
>;
