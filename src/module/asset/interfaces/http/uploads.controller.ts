import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Param,
  Post,
} from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ApiErrorResponses } from '../../../../common/http/error-response.schema.js';
import { IdempotentCreate } from '../../../../common/http/idempotent-create.decorator.js';
import { CompleteUpload } from '../../application/uploads/complete-upload.js';
import { CreateUpload } from '../../application/uploads/create-upload.js';
import { UploadUrls } from '../../application/uploads/upload-urls.js';
import {
  completeUploadResponseSchema,
  createUploadRequestSchema,
  createUploadResponseSchema,
  signUploadPartsRequestSchema,
  signUploadPartsResponseSchema,
  uploadIdSchema,
  uploadUrlSchema,
  type CompleteUploadResponse,
  type CreateUploadRequest,
  type CreateUploadResponse,
  type SignUploadPartsRequest,
  type SignUploadPartsResponse,
  type UploadUrlResponse,
} from './asset-http.schemas.js';
import {
  toCompleteUploadResponse,
  toCreateUploadResponse,
  toSignedParts,
  toUploadUrl,
} from './upload.presenter.js';

const NOT_OPEN =
  'UPLOAD_EXPIRED (the session’s TTL passed: start a new upload), UPLOAD_NOT_OPEN (already completed)';

/**
 * Direct-to-storage uploads (README §5.1, ADR 016). The browser sends the bytes straight to
 * storage; these endpoints hand out instructions and URLs, and verify completion.
 */
@ApiTags('uploads')
@ApiBearerAuth('service-token')
@ApiErrorResponses(401, 403)
@Controller({ path: 'uploads', version: '1' })
export class UploadsController {
  constructor(
    private readonly createUpload: CreateUpload,
    private readonly uploadUrls: UploadUrls,
    private readonly completeUpload: CompleteUpload,
  ) {}

  @Post()
  @IdempotentCreate()
  @ApiOperation({
    operationId: 'createUpload',
    summary:
      'Create an asset and an upload session; returns direct-to-storage instructions',
    description:
      'Files up to the multipart threshold (64 MiB) get one presigned PUT; larger files get a part size and count, and their part URLs are signed in batches. Retrying with the same Idempotency-Key returns the same asset and session.',
  })
  @ApiCreatedResponse({ standardSchema: createUploadResponseSchema })
  @ApiErrorResponses(
    400,
    {
      status: 409,
      description: `IDEMPOTENCY_KEY_IN_USE (with Retry-After), or on a retry: ${NOT_OPEN}`,
    },
    {
      status: 422,
      description:
        'UPLOAD_TOO_LARGE, CONTENT_TYPE_NOT_ALLOWED (details list the limit or the allowed types), IDEMPOTENCY_KEY_REUSED',
    },
  )
  async create(
    @Body({ schema: createUploadRequestSchema }) body: CreateUploadRequest,
    @Headers('idempotency-key') idempotencyKey: string,
    @CurrentUser('subject') caller: string,
  ): Promise<CreateUploadResponse> {
    return toCreateUploadResponse(
      await this.createUpload.execute({
        ...body,
        createdBy: caller,
        idempotencyKey,
      }),
    );
  }

  @Post(':uploadId/parts')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'signUploadParts',
    summary: 'Presigned URLs for a batch of multipart part numbers',
  })
  @ApiOkResponse({ standardSchema: signUploadPartsResponseSchema })
  @ApiErrorResponses(
    {
      status: 400,
      description:
        'VALIDATION_FAILED, INVALID_PART_NUMBER (outside 1…partCount)',
    },
    404,
    {
      status: 409,
      description: `UPLOAD_MODE_MISMATCH (a single-PUT upload), ${NOT_OPEN}`,
    },
  )
  async signParts(
    @Param('uploadId', { schema: uploadIdSchema }) uploadId: string,
    @Body({ schema: signUploadPartsRequestSchema })
    body: SignUploadPartsRequest,
  ): Promise<SignUploadPartsResponse> {
    return toSignedParts(
      await this.uploadUrls.signParts(uploadId, body.partNumbers),
    );
  }

  @Post(':uploadId/url')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'renewUploadUrl',
    summary: 'A fresh presigned PUT for a single-PUT upload whose URL expired',
  })
  @ApiOkResponse({ standardSchema: uploadUrlSchema })
  @ApiErrorResponses(400, 404, {
    status: 409,
    description: `UPLOAD_MODE_MISMATCH (a multipart upload), ${NOT_OPEN}`,
  })
  async renewUrl(
    @Param('uploadId', { schema: uploadIdSchema }) uploadId: string,
  ): Promise<UploadUrlResponse> {
    return toUploadUrl(await this.uploadUrls.renewPut(uploadId));
  }

  @Post(':uploadId/complete')
  @HttpCode(200)
  @ApiOperation({
    operationId: 'completeUpload',
    summary:
      'The browser finished uploading: verify against storage and queue processing',
    description:
      'Required for both modes. Storage is the only source of truth: a single PUT is checked with HEAD; a multipart upload is completed from the parts storage lists (ETags or sizes in the request body are ignored). Repeating the call returns the same result.',
  })
  @ApiOkResponse({ standardSchema: completeUploadResponseSchema })
  @ApiErrorResponses(
    400,
    404,
    {
      status: 409,
      description: `INCOMPLETE_UPLOAD (details.missingPartNumbers: upload them, then call again; nothing changed), ${NOT_OPEN}`,
    },
    {
      status: 422,
      description:
        'UPLOAD_SIZE_MISMATCH: storage holds a different size than declared (details say which part)',
    },
  )
  async complete(
    @Param('uploadId', { schema: uploadIdSchema }) uploadId: string,
  ): Promise<CompleteUploadResponse> {
    return toCompleteUploadResponse(
      await this.completeUpload.execute(uploadId),
    );
  }
}
