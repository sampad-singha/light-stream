/**
 * Failure scenario (README §12, ADR 025): Redis is flushed while work is queued and running.
 * Expected: the maintenance timers (not in Redis) keep running; the lost-work reconciler
 * replaces every lost job (keeping finished steps) and every asset reaches a final state.
 */
import { flushTestRedis } from '../../support/setup-redis.js';
import { e2eSettings } from '../support/e2e-env.js';
import { useE2E } from '../support/harness.js';
import { PDF, png, video } from '../support/media.js';

describe('failure: FLUSHDB on Redis during processing', () => {
  const e2e = useE2E();

  it('brings every asset to a final state through the reconcilers', async () => {
    // A video being encoded, and a second one queued behind it (one video at a time).
    const running = await e2e.api.upload({
      type: 'video',
      fileName: 'running.mp4',
      contentType: 'video/mp4',
      bytes: video({ seconds: 30, size: '1280x720', bitrate: '2M' }),
    });
    const deadline = Date.now() + 3 * 60_000;
    for (;;) {
      const tasks =
        (await e2e.api.history(running.assetId)).jobs[0]?.tasks ?? [];
      if (tasks.some((t) => t.status === 'running')) break;
      if (Date.now() > deadline) throw new Error('No rendition started');
      await new Promise((r) => setTimeout(r, 500));
    }
    const waiting = await e2e.api.upload({
      type: 'video',
      fileName: 'waiting.mp4',
      contentType: 'video/mp4',
      bytes: video({ seconds: 10 }),
    });
    expect((await e2e.api.asset(waiting.assetId)).status).toBe('queued');

    // The E2E stack's own Redis, database 15; refuses database 0 and the dev database.
    await flushTestRedis(e2eSettings().redisUrl);

    // Documents and images completed after the flush go through the emptied queues.
    const doc = await e2e.api.upload({
      type: 'document',
      fileName: 'after-flush.pdf',
      contentType: 'application/pdf',
      bytes: PDF,
    });
    const image = await e2e.api.upload({
      type: 'image',
      fileName: 'after-flush.png',
      contentType: 'image/png',
      bytes: await png(800, 600),
    });

    for (const { assetId } of [running, waiting, doc, image]) {
      const asset = await e2e.api.waitForStatus(
        assetId,
        ['ready', 'failed'],
        8 * 60_000,
      );
      expect(asset).toMatchObject({ status: 'ready', errorCode: null });
    }
    // The queued video lost its queue job: a replacement job did it (recoveryCount).
    const history = await e2e.api.history(waiting.assetId);
    expect(history.jobs[0]!.recoveryCount).toBeGreaterThanOrEqual(1);
    for (const { assetId } of [running, waiting, doc, image]) {
      await e2e.waitForWebhook(assetId, 'asset.processing.completed');
    }
  });
});
