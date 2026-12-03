import type { JobQueueName } from '../../../../common/jobs/job-queue.port.js';
import { DomainError } from '../../../../common/errors/domain-error.js';
import type { ProcessingPipeline } from '../../domain/processing-job.js';

/**
 * Which queue runs each pipeline. Generic files only get validated (Task 8): light work,
 * like documents.
 */
export const PIPELINE_QUEUES: Readonly<
  Record<ProcessingPipeline, JobQueueName>
> = {
  video: 'video',
  document: 'document',
  image: 'image',
  file: 'document',
};

/** The queues processing jobs go to. */
export const PROCESSING_QUEUES: readonly JobQueueName[] = [
  ...new Set(Object.values(PIPELINE_QUEUES)),
];

export function pipelinesOn(queue: JobQueueName): ProcessingPipeline[] {
  return (Object.keys(PIPELINE_QUEUES) as ProcessingPipeline[]).filter(
    (pipeline) => PIPELINE_QUEUES[pipeline] === queue,
  );
}

export function isPipeline(value: string): value is ProcessingPipeline {
  return Object.hasOwn(PIPELINE_QUEUES, value);
}

/** The errorCode recorded for a failed attempt: a domain error's own code, or a generic one. */
export function processingErrorCode(error: unknown): string {
  return error instanceof DomainError ? error.code : 'PROCESSING_FAILED';
}
