import type { ProcessingJob } from '../../domain/processing-job.js';

export abstract class ProcessingJobRepository {
  abstract findById(id: string): Promise<ProcessingJob | null>;
  /** Oldest first. */
  abstract listByAsset(assetId: string): Promise<ProcessingJob[]>;
  /** Processing jobs and video tasks of the asset that are `running` in the database. */
  abstract countRunningWork(assetId: string): Promise<number>;
  /** The asset's jobs, with their tasks. */
  abstract deleteByAsset(assetId: string): Promise<number>;
  abstract create(job: ProcessingJob): Promise<void>;
  abstract save(job: ProcessingJob): Promise<void>;
}
