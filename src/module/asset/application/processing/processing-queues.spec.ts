import { JobTimeoutError } from '../../../../common/jobs/job-errors.js';
import {
  PIPELINE_QUEUES,
  PROCESSING_QUEUES,
  isPipeline,
  pipelinesOn,
  processingErrorCode,
} from './processing-queues.js';

describe('processing queues', () => {
  it('runs each pipeline on its own queue, generic files with documents', () => {
    expect(PIPELINE_QUEUES).toEqual({
      video: 'video',
      document: 'document',
      image: 'image',
      file: 'document',
    });
    expect(PROCESSING_QUEUES).toEqual(['video', 'document', 'image']);
    expect(pipelinesOn('document')).toEqual(['document', 'file']);
    expect(pipelinesOn('maintenance')).toEqual([]);
  });

  it('recognises pipeline names only', () => {
    expect(isPipeline('video')).toBe(true);
    expect(isPipeline('maintenance')).toBe(false);
    expect(isPipeline('toString')).toBe(false);
  });

  it("takes a domain error's code as the errorCode, else PROCESSING_FAILED", () => {
    expect(processingErrorCode(new JobTimeoutError(1000))).toBe(
      'PROCESSING_TIMEOUT',
    );
    expect(processingErrorCode(new Error('boom'))).toBe('PROCESSING_FAILED');
    expect(processingErrorCode('a string')).toBe('PROCESSING_FAILED');
  });
});
