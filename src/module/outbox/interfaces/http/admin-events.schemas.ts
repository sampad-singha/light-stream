/**
 * The admin replay endpoint's request and response (ADR 022 §7), part of docs/openapi.json.
 */
import { z } from 'zod';
import {
  cursorQuerySchema,
  limitQuerySchema,
  nextCursorSchema,
} from '../../../../common/http/pagination.js';
import { PUBLISHED_EVENT_TYPES } from '../../../asset/domain/asset-status.js';
import { ASSET_ID_PATTERN } from '../../../asset/domain/ids.js';

const isoDateTime = z.iso.datetime({ offset: true });

export const replayEventsRequestSchema = z
  .strictObject({
    assetId: z
      .string()
      .regex(ASSET_ID_PATTERN, 'must be an asset id (ast_…)')
      .optional()
      .describe('Replay this asset’s events'),
    from: isoDateTime
      .optional()
      .describe('Events that occurred at or after this time (with `to`)'),
    to: isoDateTime.optional().describe('… and before this time (exclusive)'),
    eventType: z.enum(PUBLISHED_EVENT_TYPES).optional(),
    status: z
      .enum(['dead', 'sent', 'any'])
      .default('dead')
      .describe(
        'Which events: dead (default), sent, or any (dead and sent). Pending events are never replayed',
      ),
    dryRun: z
      .boolean()
      .default(false)
      .describe('Only count the matching events'),
  })
  .superRefine((body, ctx) => {
    const hasRange = body.from !== undefined || body.to !== undefined;
    if (hasRange && (body.from === undefined || body.to === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: [body.from === undefined ? 'from' : 'to'],
        message: 'from and to go together',
      });
    } else if (hasRange && Date.parse(body.from!) >= Date.parse(body.to!)) {
      ctx.addIssue({
        code: 'custom',
        path: ['to'],
        message: 'must be after from',
      });
    }
    if (body.assetId === undefined && !hasRange) {
      ctx.addIssue({
        code: 'custom',
        path: ['assetId'],
        message: 'give an assetId or a time range (from and to)',
      });
    }
  })
  .meta({ id: 'ReplayEventsRequest' });
export type ReplayEventsRequest = z.infer<typeof replayEventsRequestSchema>;

export const replayEventsResponseSchema = z
  .object({
    matched: z.number().int().describe('Events the filter matches'),
    replayed: z
      .number()
      .int()
      .describe(
        'Events reset to pending, keeping their eventId (0 on a dry run)',
      ),
    dryRun: z.boolean(),
  })
  .meta({ id: 'ReplayEventsResponse' });
export type ReplayEventsResponse = z.infer<typeof replayEventsResponseSchema>;

const EVENT_ID_PATTERN = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;
const timestamp = z.iso.datetime();

/** `GET /admin/outbox` (ADR 026 §6). */
export const adminOutboxQuery = {
  status: z
    .enum(['pending', 'sent', 'dead'])
    .optional()
    .describe('Only events in this delivery state, e.g. dead'),
  eventType: z.enum(PUBLISHED_EVENT_TYPES).optional(),
  assetId: z
    .string()
    .regex(ASSET_ID_PATTERN, 'must be an asset id (ast_…)')
    .optional(),
  limit: limitQuerySchema(50, 200),
  cursor: cursorQuerySchema(EVENT_ID_PATTERN, 'event'),
};

export const adminOutboxResponseSchema = z
  .object({
    items: z.array(
      z
        .object({
          eventId: z.string(),
          eventType: z.string(),
          assetId: z.string(),
          assetVersion: z.number().int(),
          status: z.enum(['pending', 'sent', 'dead']),
          attempts: z
            .number()
            .int()
            .describe('Attempts in the current delivery window'),
          occurredAt: timestamp,
          createdAt: timestamp,
          deliveryStartedAt: timestamp.describe(
            'Start of the current delivery window: creation, or the last replay',
          ),
          nextAttemptAt: timestamp,
          sentAt: timestamp.nullable(),
          deadAt: timestamp.nullable(),
          lastStatusCode: z.number().int().nullable(),
          lastError: z.string().nullable(),
          correlationId: z.string().nullable(),
        })
        .meta({ id: 'AdminOutboxEvent' }),
    ),
    nextCursor: nextCursorSchema,
  })
  .meta({ id: 'AdminOutboxList' });
export type AdminOutboxResponse = z.infer<typeof adminOutboxResponseSchema>;
