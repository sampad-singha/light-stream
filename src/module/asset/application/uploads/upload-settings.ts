import type { UploadPlanSettings } from '../../domain/upload-plan.js';
import type { UploadPolicies } from '../../domain/upload-policy.js';

/**
 * Upload configuration, as the use cases see it. Built from validated env vars
 * (`uploadSettingsFromEnv`), so every limit and lifetime is a config value (plan rule 7).
 */
export abstract class UploadSettings implements UploadPlanSettings {
  abstract readonly policies: UploadPolicies;
  abstract readonly multipartThresholdBytes: number;
  abstract readonly partSizeBytes: number;
  abstract readonly sessionTtlSeconds: number;
  abstract readonly urlTtlSeconds: number;
  abstract readonly expiryGraceSeconds: number;
}
