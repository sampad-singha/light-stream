/**
 * How a file is uploaded: one presigned PUT, or a multipart upload of fixed-size parts.
 * Chosen once, at creation, and stored on the session, so a config change never changes
 * the rules for an upload already in progress.
 */
export type UploadPlan =
  | { mode: 'single' }
  | { mode: 'multipart'; partSizeBytes: number; partCount: number };

export interface UploadPlanSettings {
  /** Files up to this size (inclusive) use a single PUT. */
  multipartThresholdBytes: number;
  partSizeBytes: number;
}

export function planUpload(
  sizeBytes: number,
  settings: UploadPlanSettings,
): UploadPlan {
  if (sizeBytes <= settings.multipartThresholdBytes) return { mode: 'single' };
  return {
    mode: 'multipart',
    partSizeBytes: settings.partSizeBytes,
    partCount: Math.ceil(sizeBytes / settings.partSizeBytes),
  };
}

/** Every part is `partSizeBytes` except the last, which holds the remainder. */
export function expectedPartSize(
  plan: Extract<UploadPlan, { mode: 'multipart' }>,
  sizeBytes: number,
  partNumber: number,
): number {
  return partNumber < plan.partCount
    ? plan.partSizeBytes
    : sizeBytes - plan.partSizeBytes * (plan.partCount - 1);
}

export interface StoredPart {
  partNumber: number;
  etag: string;
  sizeBytes: number;
}

export type PartsVerdict =
  /** `parts` are exactly 1…partCount, in order, taken from storage's own list. */
  | { kind: 'complete'; parts: StoredPart[] }
  | { kind: 'incomplete'; missingPartNumbers: number[] }
  | {
      kind: 'size_mismatch';
      partNumber: number;
      expectedBytes: number;
      actualBytes: number;
    };

/**
 * Checks the parts storage holds (from ListParts, never from the client) against the plan.
 * Parts numbered above `partCount` are ignored: they were never signed, and completing with
 * parts 1…partCount discards them.
 */
export function checkStoredParts(
  plan: Extract<UploadPlan, { mode: 'multipart' }>,
  sizeBytes: number,
  stored: readonly StoredPart[],
): PartsVerdict {
  const byNumber = new Map(stored.map((p) => [p.partNumber, p]));
  const missingPartNumbers: number[] = [];
  const parts: StoredPart[] = [];
  for (let n = 1; n <= plan.partCount; n++) {
    const part = byNumber.get(n);
    if (part) parts.push(part);
    else missingPartNumbers.push(n);
  }
  if (missingPartNumbers.length > 0) {
    return { kind: 'incomplete', missingPartNumbers };
  }
  for (const part of parts) {
    const expected = expectedPartSize(plan, sizeBytes, part.partNumber);
    if (part.sizeBytes !== expected) {
      return {
        kind: 'size_mismatch',
        partNumber: part.partNumber,
        expectedBytes: expected,
        actualBytes: part.sizeBytes,
      };
    }
  }
  return { kind: 'complete', parts };
}
