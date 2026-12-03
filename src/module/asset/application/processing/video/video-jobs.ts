import type { JobPayload } from '../../../../../common/jobs/job-queue.port.js';

/**
 * The queue jobs a video's processing fans out to (ADR 020), all on the `video` queue. Ids
 * derive from the processing job's: `job_…-1080p`, `job_…-audio`, `job_…-finalize`.
 */
export const VIDEO_JOB_TYPES = {
  rendition: 'video.rendition',
  audio: 'video.audio',
  finalize: 'video.finalize',
} as const;

export function isVideoTaskJob(type: string): boolean {
  return type === VIDEO_JOB_TYPES.rendition || type === VIDEO_JOB_TYPES.audio;
}

export function finalizeJobId(processingJobId: string): string {
  return `${processingJobId}-finalize`;
}

/** The parent processing job named in a child job's payload. */
export function processingJobIdOf(payload: JobPayload): string {
  const id = payload.processingJobId;
  if (typeof id !== 'string' || !id) {
    throw new Error('The job payload names no processingJobId');
  }
  return id;
}
