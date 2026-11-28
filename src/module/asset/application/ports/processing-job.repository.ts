import type { ProcessingJob } from '../../domain/processing-job.js';

export abstract class ProcessingJobRepository {
  abstract findById(id: string): Promise<ProcessingJob | null>;
  /** Oldest first. */
  abstract listByAsset(assetId: string): Promise<ProcessingJob[]>;
  abstract create(job: ProcessingJob): Promise<void>;
  abstract save(job: ProcessingJob): Promise<void>;
}
