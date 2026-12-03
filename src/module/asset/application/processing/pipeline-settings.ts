import type { UploadPolicies } from '../../domain/upload-policy.js';

/** Pipeline configuration (ADR 019), built from env vars (`pipelineSettingsFromEnv`). */
export abstract class PipelineSettings {
  /** The same size limits and allowlists as at upload, checked again on the real bytes. */
  policies: UploadPolicies;
  /** Bytes read from the start of a file to detect its type and read image headers. */
  headBytes: number;
  imageMaxPixels: number;
  imageVariants: {
    enabled: boolean;
    widths: readonly number[];
    quality: number;
  };
}
