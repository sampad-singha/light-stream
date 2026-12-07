/**
 * Failure scenario (README §12): PostgreSQL restarts while a job runs. Expected: the api's
 * readiness reports it and recovers; the job's failed writes make at most a transient
 * failure that is retried; the asset becomes ready and Main gets every event.
 */
import { useE2E } from '../support/harness.js';
import { video } from '../support/media.js';
import { restartService, waitForStackReady } from '../support/stack.js';

describe('failure: PostgreSQL restarts during a job', () => {
  const e2e = useE2E();

  it('recovers: the job finishes and every event reaches Main', async () => {
    const { assetId } = await e2e.api.upload({
      type: 'video',
      fileName: 'db-restart.mp4',
      contentType: 'video/mp4',
      bytes: video({ seconds: 30, size: '1280x720', bitrate: '2M' }),
    });
    const deadline = Date.now() + 3 * 60_000;
    while ((await e2e.api.asset(assetId)).status !== 'processing') {
      if (Date.now() > deadline) throw new Error('Processing never started');
      await new Promise((r) => setTimeout(r, 500));
    }

    await restartService('postgres');
    await waitForStackReady();

    const asset = await e2e.api.waitForStatus(
      assetId,
      ['ready', 'failed'],
      8 * 60_000,
    );
    expect(asset).toMatchObject({ status: 'ready', errorCode: null });
    await e2e.waitForWebhook(assetId, 'asset.processing.completed');
    expect(
      [...new Set(e2e.webhooksFor(assetId).map((w) => w.body.eventType))].sort(
        (a, b) => String(a).localeCompare(String(b)),
      ),
    ).toEqual([
      'asset.processing.completed',
      'asset.processing.started',
      'asset.uploaded',
    ]);
  });
});
