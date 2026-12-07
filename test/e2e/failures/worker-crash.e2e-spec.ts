/**
 * Failure scenario (README §12): a worker dies mid-transcode. Expected: once the job's lock
 * expires, only the interrupted rendition runs again; renditions finished before the crash
 * keep their results; the asset becomes ready and Main gets one `completed` event.
 */
import { useE2E } from '../support/harness.js';
import { play } from '../support/hls-player.js';
import { video } from '../support/media.js';
import { killService, startServices } from '../support/stack.js';

describe('failure: the worker is killed during transcoding', () => {
  const e2e = useE2E();

  it('resumes after a restart and finishes, redoing only the interrupted rendition', async () => {
    const { assetId } = await e2e.api.upload({
      type: 'video',
      fileName: 'long-lecture.mp4',
      contentType: 'video/mp4',
      bytes: video({ seconds: 40, size: '1280x720', bitrate: '2M' }),
    });

    // Wait until one rendition is done and another is being encoded.
    const deadline = Date.now() + 5 * 60_000;
    let before = await e2e.api.history(assetId);
    for (;;) {
      const tasks = before.jobs[0]?.tasks ?? [];
      if (
        tasks.some((t) => t.status === 'succeeded') &&
        tasks.some((t) => t.status === 'running' && t.progress > 0)
      ) {
        break;
      }
      if (Date.now() > deadline) throw new Error('No rendition started');
      await new Promise((r) => setTimeout(r, 500));
      before = await e2e.api.history(assetId);
    }
    const finished = before.jobs[0]!.tasks.filter(
      (t) => t.status === 'succeeded',
    );
    const interrupted = before.jobs[0]!.tasks.find(
      (t) => t.status === 'running',
    )!;

    await killService('worker');
    expect((await e2e.api.asset(assetId)).status).toBe('processing');
    await startServices('worker');

    const asset = await e2e.api.waitForStatus(
      assetId,
      ['ready', 'failed'],
      8 * 60_000,
    );
    expect(asset).toMatchObject({ status: 'ready', errorCode: null });

    const after = await e2e.api.history(assetId);
    const tasks = new Map(after.jobs[0]!.tasks.map((t) => [t.taskId, t]));
    for (const task of finished) {
      expect(tasks.get(task.taskId)).toMatchObject({
        status: 'succeeded',
        attempts: task.attempts,
      });
    }
    expect(tasks.get(interrupted.taskId)!.status).toBe('succeeded');
    expect(tasks.get(interrupted.taskId)!.attempts).toBeGreaterThan(
      interrupted.attempts,
    );

    await e2e.waitForWebhook(assetId, 'asset.processing.completed');
    const completed = e2e
      .webhooksFor(assetId)
      .filter((w) => w.body.eventType === 'asset.processing.completed');
    expect(new Set(completed.map((w) => w.eventId)).size).toBe(1);
    const session = await e2e.api.playbackSession(assetId);
    expect((await play(session.url)).segments).toBeGreaterThan(0);
  });
});
