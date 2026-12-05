import {
  InvalidStateTransitionError,
  MissingErrorCodeError,
} from './errors.js';
import { ProcessingJob } from './processing-job.js';

const T0 = new Date('2026-01-01T00:00:00Z');
const T1 = new Date('2026-01-01T00:01:00Z');
const T2 = new Date('2026-01-01T00:02:00Z');

function newJob(): ProcessingJob {
  return ProcessingJob.create({
    id: 'job_1',
    assetId: 'ast_1',
    pipeline: 'document',
    at: T0,
  });
}

describe('ProcessingJob', () => {
  it('is created queued with no attempts or checkpoints', () => {
    const job = newJob();

    expect(job.status).toBe('queued');
    expect(job.attempts).toBe(0);
    expect(job.checkpoints).toEqual([]);
  });

  it('counts an attempt each time it starts', () => {
    const job = newJob();

    job.start(T1);
    job.retryLater('PROCESSING_TIMEOUT', T1);
    job.start(T2);

    expect(job.status).toBe('running');
    expect(job.attempts).toBe(2);
    expect(job.errorCode).toBeNull();
    expect(job.toProps().startedAt).toEqual(T1);
  });

  it('waits queued between attempts, keeping the last errorCode', () => {
    const job = newJob();
    job.start(T1);

    job.retryLater('PROCESSING_FAILED', T2);

    expect(job.status).toBe('queued');
    expect(job.errorCode).toBe('PROCESSING_FAILED');
    expect(job.toProps().updatedAt).toEqual(T2);
    expect(() => job.retryLater('X', T2)).toThrow(InvalidStateTransitionError);
  });

  it('goes back to queued without an error when a worker hands it back', () => {
    const job = newJob();
    job.start(T1);

    job.release(T2);

    expect(job.status).toBe('queued');
    expect(job.errorCode).toBeNull();
    expect(job.attempts).toBe(1);
    expect(() => job.release(T2)).toThrow(InvalidStateTransitionError);
  });

  it('fails for good from running or queued, never again after', () => {
    const running = newJob();
    running.start(T1);
    running.fail('PROCESSING_TIMEOUT', T2);
    const queued = newJob();
    queued.fail('PROCESSING_INTERRUPTED', T2);

    for (const job of [running, queued]) {
      expect(job.status).toBe('failed');
      expect(job.isFinished).toBe(true);
      expect(job.toProps().finishedAt).toEqual(T2);
      expect(() => job.fail('X', T2)).toThrow(InvalidStateTransitionError);
      expect(() => job.start(T2)).toThrow(InvalidStateTransitionError);
    }
  });

  it('keeps checkpoints across retries so completed steps are skipped', () => {
    const job = newJob();
    job.start(T1);
    job.completeStep('validation', T1);
    job.retryLater('CRASH', T1);

    job.start(T2);

    expect(job.isStepDone('validation')).toBe(true);
    expect(job.isStepDone('metadata_extraction')).toBe(false);
  });

  it('checkpoints a step idempotently, keeping the first record', () => {
    const job = newJob();
    job.start(T1);

    job.completeStep('validation', T1);
    job.completeStep('validation', T2);

    expect(job.checkpoints).toEqual([{ step: 'validation', completedAt: T1 }]);
  });

  it('lets a stalled running job be taken over by another start', () => {
    const job = newJob();
    job.start(T1);

    job.start(T2);

    expect(job.attempts).toBe(2);
  });

  it('cannot start again once succeeded', () => {
    const job = newJob();
    job.start(T1);
    job.succeed(T2);

    expect(job.toProps().progress).toBe(100);
    expect(() => job.start(T2)).toThrow(InvalidStateTransitionError);
  });

  it('only records progress and steps while running', () => {
    const job = newJob();

    expect(() => job.completeStep('validation', T1)).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => job.reportProgress(50, T1)).toThrow(
      InvalidStateTransitionError,
    );
  });

  it('clamps progress to 0–100', () => {
    const job = newJob();
    job.start(T1);

    job.reportProgress(140, T1);
    expect(job.toProps().progress).toBe(100);
    job.reportProgress(-5, T1);
    expect(job.toProps().progress).toBe(0);
  });

  it('requires an errorCode to fail', () => {
    const job = newJob();
    job.start(T1);

    expect(() => job.fail('', T1)).toThrow(MissingErrorCodeError);
  });
});

describe('ProcessingJob.replacing (a lost job, ADR 025)', () => {
  const at = new Date('2026-12-05T12:00:00.000Z');
  const later = new Date('2026-12-05T13:00:00.000Z');

  it('keeps the completed steps (but those to redo), counts one more recovery, starts queued', () => {
    const lost = ProcessingJob.create({
      id: 'job_1',
      assetId: 'ast_1',
      pipeline: 'video',
      at,
    });
    lost.start(at);
    lost.completeStep('validation', at);
    lost.completeStep('metadata_extraction', at);
    lost.completeStep('transcoding', at);

    const next = ProcessingJob.replacing(lost, {
      id: 'job_2',
      at: later,
      redo: ['transcoding'],
    });

    expect(next.toProps()).toMatchObject({
      id: 'job_2',
      assetId: 'ast_1',
      pipeline: 'video',
      status: 'queued',
      attempts: 0,
      errorCode: null,
      recoveryCount: 1,
      createdAt: later,
    });
    expect(next.checkpoints.map((c) => c.step)).toEqual([
      'validation',
      'metadata_extraction',
    ]);
    expect(
      ProcessingJob.replacing(next, { id: 'job_3', at: later }).recoveryCount,
    ).toBe(2);
  });
});
