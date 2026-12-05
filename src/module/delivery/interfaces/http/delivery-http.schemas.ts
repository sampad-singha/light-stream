/**
 * The fallback session endpoints and the admin block (ADR 023 §9–10), part of
 * docs/openapi.json. Responses carry delivery URLs on the edge's hostname: never storage keys
 * or storage URLs.
 */
import { z } from 'zod';
import { assetIdSchema as assetId } from '../../../asset/interfaces/http/asset-http.schemas.js';

const sessionId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'must be 1-64 of A-Z a-z 0-9 _ -')
  .optional()
  .describe(
    'Main’s random session id, put in the token as `sid`. Never a user id: only Main can map it to a user',
  );
const isoDateTime = z.iso.datetime({ offset: true });

export const sessionRequestSchema = z
  .strictObject({ assetId, sessionId })
  .meta({ id: 'DeliverySessionRequest' });
export type SessionRequestBody = z.infer<typeof sessionRequestSchema>;

export const downloadSessionRequestSchema = z
  .strictObject({
    assetId,
    sessionId,
    fileName: z
      .string()
      .min(1)
      .max(255)
      .refine(
        isPlainFileName,
        'must be a file name without control characters or slashes',
      )
      .optional()
      .describe(
        'The name the browser saves the file under: 1-255 characters, no control characters, slashes or backslashes. Default: the uploaded name, with the extension of the real type',
      ),
  })
  .meta({ id: 'DownloadSessionRequest' });
export type DownloadSessionRequestBody = z.infer<
  typeof downloadSessionRequestSchema
>;

export const playbackSessionSchema = z
  .object({
    url: z.url().describe('The master playlist'),
    baseUrl: z
      .url()
      .describe('Everything of this asset version is relative to it'),
    profileVersion: z.number().int(),
    expiresAt: isoDateTime,
  })
  .meta({ id: 'PlaybackSession' });
export type PlaybackSessionView = z.infer<typeof playbackSessionSchema>;

export const viewSessionSchema = z
  .object({
    url: z.url().describe('The image itself, or a video’s poster'),
    baseUrl: z.url(),
    variants: z
      .array(
        z.object({
          name: z.string(),
          width: z.number().int(),
          height: z.number().int(),
          url: z.url(),
        }),
      )
      .describe('Resized WebP copies of an image, smallest first'),
    expiresAt: isoDateTime,
  })
  .meta({ id: 'ViewSession' });
export type ViewSessionView = z.infer<typeof viewSessionSchema>;

export const downloadSessionSchema = z
  .object({
    url: z.url(),
    fileName: z.string(),
    expiresAt: isoDateTime,
  })
  .meta({ id: 'DownloadSession' });
export type DownloadSessionView = z.infer<typeof downloadSessionSchema>;

export const blockAssetRequestSchema = z
  .strictObject({
    reason: z
      .string()
      .min(1)
      .max(500)
      .optional()
      .describe('Kept with the entry and logged'),
  })
  .meta({ id: 'BlockAssetRequest' });
export type BlockAssetRequestBody = z.infer<typeof blockAssetRequestSchema>;

export const blockAssetResponseSchema = z
  .object({
    assetId,
    blockedUntil: isoDateTime.describe(
      'The edge refuses the asset until then (EDGE_DENY_LIST_TTL)',
    ),
  })
  .meta({ id: 'BlockAssetResponse' });
export type BlockAssetResponseView = z.infer<typeof blockAssetResponseSchema>;

export { assetId as deliveryAssetIdSchema };

/** No control characters (C0, DEL), `/` or `\`: the name is only for Content-Disposition. */
function isPlainFileName(name: string): boolean {
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || code === 0x2f || code === 0x5c) {
      return false;
    }
  }
  return true;
}
