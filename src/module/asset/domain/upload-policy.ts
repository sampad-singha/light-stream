import type { AssetType } from './asset-status.js';
import { ContentTypeNotAllowedError, UploadTooLargeError } from './errors.js';

/**
 * What one asset type may upload. The declared type and size are hints from the browser:
 * this check refuses obviously wrong requests early; Task 8 checks the real bytes.
 */
export interface UploadPolicy {
  maxSizeBytes: number;
  /** `type/subtype`, `type/*` or `*` + `/*`, lowercase. */
  allowedContentTypes: readonly string[];
}

export type UploadPolicies = Readonly<Record<AssetType, UploadPolicy>>;

/** `Video/MP4; codecs=avc1` → `video/mp4`. */
export function normalizeContentType(value: string): string {
  return (value.split(';')[0] ?? '').trim().toLowerCase();
}

export function contentTypeMatches(
  pattern: string,
  contentType: string,
): boolean {
  if (pattern === '*/*') return true;
  if (pattern.endsWith('/*')) {
    return contentType.startsWith(pattern.slice(0, -1));
  }
  return pattern === contentType;
}

/** Whether a (normalised) content type is on the policy's allowlist. */
export function allowsContentType(
  policy: UploadPolicy,
  contentType: string,
): boolean {
  return policy.allowedContentTypes.some((p) =>
    contentTypeMatches(p, contentType),
  );
}

/** Throws `UploadTooLargeError` or `ContentTypeNotAllowedError`. */
export function assertUploadAllowed(
  assetType: AssetType,
  policy: UploadPolicy,
  declared: { contentType: string; sizeBytes: number },
): void {
  const contentType = normalizeContentType(declared.contentType);
  if (
    !policy.allowedContentTypes.some((p) => contentTypeMatches(p, contentType))
  ) {
    throw new ContentTypeNotAllowedError(
      assetType,
      contentType,
      policy.allowedContentTypes,
    );
  }
  if (declared.sizeBytes > policy.maxSizeBytes) {
    throw new UploadTooLargeError(
      assetType,
      declared.sizeBytes,
      policy.maxSizeBytes,
    );
  }
}
