/**
 * Request and response shapes of the internal API: the contract with Main, published as
 * docs/openapi.json. Breaking changes (removing or renaming a field, changing a type) need a
 * new API version; adding an optional field does not (ADR 014).
 */
import { z } from 'zod';
import { ASSET_OUTPUT_KINDS } from '../../domain/asset-output.js';
import { ASSET_STATUSES, ASSET_TYPES } from '../../domain/asset-status.js';
import { ASSET_ID_PATTERN, UPLOAD_ID_PATTERN } from '../../domain/ids.js';
import {
  REF_ID_PATTERN,
  REF_TYPE_PATTERN,
} from '../../domain/asset-reference.js';

export const assetIdSchema = z
  .string()
  .regex(ASSET_ID_PATTERN, 'must be an asset id (ast_…)')
  .meta({ id: 'AssetId', example: 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW' });

export const uploadIdSchema = z
  .string()
  .regex(UPLOAD_ID_PATTERN, 'must be an upload id (upl_…)')
  .meta({ id: 'UploadId', example: 'upl_01JDQ8Z5K3M4N5P6Q7R8S9T0VW' });

const assetType = z.enum(ASSET_TYPES).meta({ id: 'AssetType' });
const assetStatus = z.enum(ASSET_STATUSES).meta({ id: 'AssetStatus' });
const isoDateTime = z.iso.datetime({ offset: true });

// ── Assets ──────────────────────────────────────────────────────────────────

export const assetViewSchema = z
  .object({
    assetId: assetIdSchema,
    type: assetType,
    status: assetStatus,
    version: z
      .number()
      .int()
      .describe(
        'Increments on every status change; compare with webhook assetVersion',
      ),
    attached: z
      .boolean()
      .describe('At least one of Main’s records uses it (attach / detach)'),
    referenceCount: z
      .number()
      .int()
      .describe('How many of Main’s records use it'),
    errorCode: z.string().nullable().describe('Set when status is failed'),
    detectedContentType: z
      .string()
      .nullable()
      .describe(
        'The real type, detected from the bytes during processing (null until then). Delivery uses it, not the type declared at upload',
      ),
    profileVersion: z.number().int().nullable(),
    metadata: z
      .record(z.string(), z.unknown())
      .describe(
        'Facts found while processing: sizeBytes; images width and height; videos durationSeconds, width, height, codecs…',
      ),
    outputs: z
      .array(
        z.object({
          kind: z.enum(ASSET_OUTPUT_KINDS),
          profileVersion: z.number().int().nullable(),
        }),
      )
      .describe('Which outputs exist. Never storage keys or URLs.'),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .meta({ id: 'AssetView' });
export type AssetView = z.infer<typeof assetViewSchema>;

export const batchGetAssetsRequestSchema = z
  .object({ assetIds: z.array(assetIdSchema).min(1).max(100) })
  .meta({ id: 'BatchGetAssetsRequest' });
export type BatchGetAssetsRequest = z.infer<typeof batchGetAssetsRequestSchema>;

export const batchGetAssetsResponseSchema = z
  .object({
    assets: z.array(assetViewSchema),
    notFound: z.array(assetIdSchema),
  })
  .meta({ id: 'BatchGetAssetsResponse' });
export type BatchGetAssetsResponse = z.infer<
  typeof batchGetAssetsResponseSchema
>;

export const attachmentRequestSchema = z
  .strictObject({
    refType: z
      .string()
      .regex(
        REF_TYPE_PATTERN,
        'must be lowercase: a-z 0-9 _ . -, starting with a letter',
      )
      .describe('Main’s record type, e.g. section_video'),
    refId: z
      .union([
        z
          .string()
          .regex(REF_ID_PATTERN, 'must be 1-128 of A-Z a-z 0-9 _ . : -'),
        z.number().int().nonnegative(),
      ])
      .transform(String)
      .describe('Main’s record id (a number or a string; stored as text)'),
  })
  .meta({ id: 'AttachmentRequest' });
export type AttachmentRequest = z.infer<typeof attachmentRequestSchema>;

export const attachmentResponseSchema = z
  .object({
    assetId: assetIdSchema,
    attached: z.boolean(),
    referenceCount: z.number().int(),
  })
  .meta({ id: 'AttachmentResponse' });
export type AttachmentResponse = z.infer<typeof attachmentResponseSchema>;

export const assetStatusResponseSchema = z
  .object({ assetId: assetIdSchema, status: assetStatus })
  .meta({ id: 'AssetStatusResponse' });
export type AssetStatusResponse = z.infer<typeof assetStatusResponseSchema>;

export const deleteAssetQuerySchema = z.stringbool().optional();

// ── Uploads ─────────────────────────────────────────────────────────────────

/** Most part URLs one sign-parts request may ask for (ADR 016). */
export const MAX_PARTS_PER_SIGN_REQUEST = 20;

export const createUploadRequestSchema = z
  .object({
    assetType,
    fileName: z.string().trim().min(1).max(255),
    contentType: z
      .string()
      .max(255)
      .regex(/^[\w.+-]+\/[\w.+-]+$/, 'must be a MIME type')
      .describe(
        'Declared by the browser: a hint, checked against the asset type’s policy now and the bytes later',
      ),
    sizeBytes: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER)
      .describe(
        'Declared size: checked against the policy now and against storage on completion',
      ),
  })
  .meta({ id: 'CreateUploadRequest' });
export type CreateUploadRequest = z.infer<typeof createUploadRequestSchema>;

export const uploadUrlSchema = z
  .object({
    method: z.literal('PUT'),
    url: z.url().describe('The storage provider’s own endpoint, never a CDN'),
    headers: z
      .record(z.string(), z.string())
      .describe(
        'Send exactly these headers; Content-Length must equal the declared size',
      ),
    expiresAt: isoDateTime,
  })
  .meta({ id: 'UploadUrl' });
export type UploadUrlResponse = z.infer<typeof uploadUrlSchema>;

export const createUploadResponseSchema = z
  .object({
    assetId: assetIdSchema,
    uploadId: uploadIdSchema,
    expiresAt: isoDateTime.describe(
      'The session expires then; an upload not completed by then is abandoned',
    ),
    upload: z.discriminatedUnion('mode', [
      z
        .object({ mode: z.literal('single') })
        .extend(uploadUrlSchema.shape)
        .describe('One PUT of the whole file'),
      z
        .object({
          mode: z.literal('multipart'),
          partSizeBytes: z
            .number()
            .int()
            .positive()
            .describe('Every part except the last has exactly this size'),
          partCount: z.number().int().positive(),
        })
        .describe(
          `Upload parts 1…partCount; ask for their URLs in batches of up to ${MAX_PARTS_PER_SIGN_REQUEST}`,
        ),
    ]),
  })
  .meta({ id: 'CreateUploadResponse' });
export type CreateUploadResponse = z.infer<typeof createUploadResponseSchema>;

export const signUploadPartsRequestSchema = z
  .object({
    partNumbers: z
      .array(z.number().int().min(1).max(10_000))
      .min(1)
      .max(MAX_PARTS_PER_SIGN_REQUEST)
      .describe('Within 1…partCount; duplicates are ignored'),
  })
  .meta({ id: 'SignUploadPartsRequest' });
export type SignUploadPartsRequest = z.infer<
  typeof signUploadPartsRequestSchema
>;

export const signUploadPartsResponseSchema = z
  .object({
    parts: z.array(
      z.object({
        partNumber: z.number().int(),
        url: z.url().describe('PUT the part’s bytes here'),
        expiresAt: isoDateTime,
      }),
    ),
  })
  .meta({ id: 'SignUploadPartsResponse' });
export type SignUploadPartsResponse = z.infer<
  typeof signUploadPartsResponseSchema
>;

export const completeUploadResponseSchema = z
  .object({
    assetId: assetIdSchema,
    uploadId: uploadIdSchema,
    status: assetStatus.describe(
      'The asset’s current status: queued right after completion',
    ),
    sizeBytes: z.number().int().describe('Verified against what storage holds'),
    completedAt: isoDateTime,
  })
  .meta({ id: 'CompleteUploadResponse' });
export type CompleteUploadResponse = z.infer<
  typeof completeUploadResponseSchema
>;
