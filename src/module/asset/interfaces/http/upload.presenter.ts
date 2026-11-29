import type {
  PresignedPart,
  PresignedRequest,
} from '../../../../common/storage/storage.port.js';
import type { UploadCompletion } from '../../application/uploads/confirm-upload.js';
import type { CreatedUpload } from '../../application/uploads/create-upload.js';
import type {
  CompleteUploadResponse,
  CreateUploadResponse,
  SignUploadPartsResponse,
  UploadUrlResponse,
} from './asset-http.schemas.js';

/** Domain → response. Presigned URLs are short-lived instructions; object keys never leave. */
export function toUploadUrl(put: PresignedRequest): UploadUrlResponse {
  return {
    method: put.method,
    url: put.url,
    headers: { ...put.headers },
    expiresAt: put.expiresAt.toISOString(),
  };
}

export function toCreateUploadResponse(
  created: CreatedUpload,
): CreateUploadResponse {
  const { instructions } = created;
  return {
    assetId: created.assetId,
    uploadId: created.uploadId,
    expiresAt: created.expiresAt.toISOString(),
    upload:
      instructions.mode === 'single'
        ? { mode: 'single', ...toUploadUrl(instructions.put) }
        : {
            mode: 'multipart',
            partSizeBytes: instructions.partSizeBytes,
            partCount: instructions.partCount,
          },
  };
}

export function toSignedParts(
  parts: readonly PresignedPart[],
): SignUploadPartsResponse {
  return {
    parts: parts.map((p) => ({
      partNumber: p.partNumber,
      url: p.url,
      expiresAt: p.expiresAt.toISOString(),
    })),
  };
}

export function toCompleteUploadResponse(
  completion: UploadCompletion,
): CompleteUploadResponse {
  return {
    assetId: completion.assetId,
    uploadId: completion.uploadId,
    status: completion.status,
    sizeBytes: completion.sizeBytes,
    completedAt: completion.completedAt.toISOString(),
  };
}
