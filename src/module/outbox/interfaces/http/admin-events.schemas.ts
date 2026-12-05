/**
 * The admin replay endpoint's request and response (ADR 022 §7), part of docs/openapi.json.
 */
import { z } from 'zod';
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
