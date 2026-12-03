import { InvalidStateTransitionError } from './errors.js';
import { ProcessingTask } from './processing-task.js';

const T0 = new Date('2026-01-01T00:00:00Z');
const T1 = new Date('2026-01-01T00:01:00Z');
const T2 = new Date('2026-01-01T00:02:00Z');

const planned = () =>
  ProcessingTask.plan({
    processingJobId: 'job_1',
    kind: 'rendition',
    name: '720p',
    weight: 1280 * 720,
    spec: { profileVersion: 1 },
    at: T0,
  });

describe('ProcessingTask', () => {
  it('takes its queue job id from the processing job and its name', () => {
    const task = planned();

    expect(task.id).toBe('job_1-720p');
    expect(task.status).toBe('queued');
    expect(task.toProps()).toMatchObject({
      attempts: 0,
      progress: 0,
      weight: 921_600,
    });
  });

  it('runs, then succeeds with its result at 100 %', () => {
    const task = planned();
    task.start(T1);
    task.succeed({ averageBitrate: 2_500_000 }, T2);

    expect(task.status).toBe('succeeded');
    expect(task.toProps()).toMatchObject({
      attempts: 1,
      progress: 100,
      result: { averageBitrate: 2_500_000 },
      startedAt: T1,
      finishedAt: T2,
    });
    expect(() => task.start(T2)).toThrow(InvalidStateTransitionError);
  });

  it('waits queued between attempts with the errorCode, and on a hand-back without one', () => {
    const task = planned();
    task.start(T1);
    task.retryLater('TRANSCODE_STALLED', T1);
    expect(task.toProps()).toMatchObject({
      status: 'queued',
      errorCode: 'TRANSCODE_STALLED',
    });

    task.start(T2);
    task.release(T2);
    expect(task.toProps()).toMatchObject({
      status: 'queued',
      errorCode: null,
      attempts: 2,
    });
  });

  it('remembers when it first waited for disk', () => {
    const task = planned();
    task.waitForDisk(T1);
    task.waitForDisk(T2);

    expect(task.waitingForDiskSince).toEqual(T1);
    expect(task.attempts).toBe(0);
  });

  it('fails for good from queued or running, never again after', () => {
    const queued = planned();
    queued.fail('INSUFFICIENT_WORKER_DISK', T1);
    const running = planned();
    running.start(T1);
    running.fail('CORRUPT_FILE', T2);

    for (const task of [queued, running]) {
      expect(task.isFinished).toBe(true);
      expect(() => task.fail('X', T2)).toThrow(InvalidStateTransitionError);
      expect(() => task.waitForDisk(T2)).toThrow(InvalidStateTransitionError);
    }
  });
});
