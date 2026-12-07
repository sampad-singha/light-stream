/**
 * Failure scenario (README §12, ADR 020): a worker's scratch disk is too small for the source.
 * `worker-small-disk` has a 64 MiB /work; a ~30 MB source needs 2 × 30 MB + 16 MiB headroom.
 * Expected: the rendition waits in its queue (re-checked every 3 s) without using an attempt,
 * the worker stays up and ready, and a worker with room finishes the job.
 */
import { useE2E } from '../support/harness.js';
import { video } from '../support/media.js';
import {
  jsonLogs,
  startServices,
  stopService,
  waitForHttp,
} from '../support/stack.js';

describe('failure: the worker runs short of disk', () => {
  const e2e = useE2E();

  afterAll(async () => {
    await stopService('worker-small-disk');
    await startServices('worker');
  });

  it('delays the job without using attempts, without crashing; a bigger worker finishes it', async () => {
    await stopService('worker');
    const started = new Date();
    await startServices('worker-small-disk');

    const bytes = video({ seconds: 20, size: '1280x720', bitrate: '12M' });
    expect(bytes.length).toBeGreaterThan(24 * 1024 * 1024);
    const { assetId } = await e2e.api.upload({
      type: 'video',
      fileName: 'too-big-for-this-worker.mp4',
      contentType: 'video/mp4',
      bytes,
    });

    // The renditions wait for disk.
    const deadline = Date.now() + 3 * 60_000;
    for (;;) {
      const tasks = (await e2e.api.history(assetId)).jobs[0]?.tasks ?? [];
      if (tasks.some((t) => t.waitingForDiskSince !== null)) break;
      if (Date.now() > deadline) throw new Error('No task waited for disk');
      await new Promise((r) => setTimeout(r, 1000));
    }
    // ... several re-checks later: no attempt used, nothing failed, the worker still ready.
    await new Promise((r) => setTimeout(r, 15_000));
    const waiting = (await e2e.api.history(assetId)).jobs[0]!;
    expect(waiting.status).not.toBe('failed');
    for (const task of waiting.tasks) {
      expect(task.attempts).toBeLessThanOrEqual(1);
      expect(task.status).not.toBe('failed');
    }
    expect((await e2e.api.asset(assetId)).status).toBe('processing');
    await waitForHttp(`${e2e.settings.workerHealthUrl}/ready`, 10_000);
    const deferrals = (await jsonLogs('worker-small-disk', started)).filter(
      (l) =>
        /bytes free, the worker has \d+; back in the queue/.test(
          String(l.message),
        ),
    );
    expect(deferrals.length).toBeGreaterThan(2);

    // A worker with room takes over.
    await stopService('worker-small-disk');
    await startServices('worker');
    const asset = await e2e.api.waitForStatus(
      assetId,
      ['ready', 'failed'],
      8 * 60_000,
    );
    expect(asset).toMatchObject({ status: 'ready', errorCode: null });
    const done = (await e2e.api.history(assetId)).jobs[0]!;
    for (const task of done.tasks) {
      expect(task).toMatchObject({ status: 'succeeded', attempts: 1 });
    }
  });
});
