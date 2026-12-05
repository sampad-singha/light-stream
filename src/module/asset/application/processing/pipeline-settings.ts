import type { ProcessingPipeline } from '../../domain/processing-job.js';
import type { UploadPolicies } from '../../domain/upload-policy.js';

/** Pipeline configuration (ADR 019), built from env vars (`pipelineSettingsFromEnv`). */
export abstract class PipelineSettings {
  /** Pipelines that run; the others' jobs wait in their queue (ADR 021). */
  enabled: Readonly<Record<ProcessingPipeline, boolean>>;
  /** How often a waiting job of a switched-off pipeline looks again. */
  disabledRecheckMs: number;
  /** How often running work checks whether its asset is being deleted (ADR 024). */
  cancelCheckIntervalMs: number;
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
