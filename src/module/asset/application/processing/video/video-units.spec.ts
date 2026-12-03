import { ProgressReporter } from './progress-reporter.js';
import { transcodeTimeoutMs } from './video-settings.js';

const MIN = 60_000;
const timeout = {
  factor: 2,
  extraMs: 15 * MIN,
  minMs: 30 * MIN,
  maxMs: 12 * 60 * MIN,
};

describe('transcodeTimeoutMs', () => {
  it.each([
    ['a 2 s clip gets the minimum', 2, 30 * MIN],
    ['a 1 h video gets 2 h 15 min', 3600, 135 * MIN],
    ['a 10 h video is capped at 12 h', 36_000, 720 * MIN],
  ])('%s', (_name, seconds, ms) => {
    expect(transcodeTimeoutMs(seconds, timeout)).toBe(ms);
  });
});

describe('ProgressReporter', () => {
  function reporter(intervalMs = 10_000) {
    let now = 0;
    const writes: number[] = [];
    const progress = new ProgressReporter(
      async (percent) => {
        writes.push(percent);
      },
      intervalMs,
      () => now,
    );
    return {
      progress,
      writes,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it('writes at most once per interval', async () => {
    const { progress, writes, advance } = reporter();
    progress.report(0.01);
    advance(1_000);
    progress.report(0.05);
    advance(9_000);
    progress.report(0.3);
    await progress.flush();

    expect(writes).toEqual([1, 30]);
  });

  it('writes only when the whole percent changed', async () => {
    const { progress, writes, advance } = reporter(0);
    progress.report(0.501);
    advance(1);
    progress.report(0.509);
    advance(1);
    progress.report(0.51);
    await progress.flush();

    expect(writes).toEqual([50, 51]);
  });

  it('never writes 100: finishing the task does', async () => {
    const { progress, writes } = reporter(0);
    progress.report(1);
    await progress.flush();

    expect(writes).toEqual([99]);
  });

  it('drops a failed write and keeps going', async () => {
    let now = 0;
    const writes: number[] = [];
    let fail = true;
    const progress = new ProgressReporter(
      async (percent) => {
        if (fail) {
          fail = false;
          throw new Error('database down');
        }
        writes.push(percent);
      },
      0,
      () => now++,
    );
    progress.report(0.1);
    progress.report(0.2);
    await progress.flush();

    expect(writes).toEqual([20]);
  });
});
