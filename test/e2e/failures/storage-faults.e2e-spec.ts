/**
 * Failure scenario (ADR 027 §3): the worker's connections to storage are reset mid-transfer.
 * Toxiproxy sits between the worker and MinIO; `limit_data` closes a connection after N bytes
 * (downstream: MinIO → worker, a download; upstream: worker → MinIO, an upload). Expected:
 * the attempt fails as transient (never as a broken file), is retried once the network is
 * back, and the asset becomes ready.
 */
import { useE2E } from '../support/harness.js';
import { video } from '../support/media.js';
import type { AssetHistory } from '../support/streaming-client.js';
import { addToxic, removeToxic, resetToxics } from '../support/toxiproxy.js';

describe('failure: storage connections reset mid-transfer', () => {
  const e2e = useE2E();
  afterEach(() => resetToxics());

  /** An attempt failed (and will be retried): the job's or a rendition's. */
  const failedAttempt = (history: AssetHistory) => {
    const job = history.jobs[0];
    if (!job) return false;
    return (
      job.attempts >= 2 ||
      job.tasks.some((t) => t.attempts >= 2 || t.errorCode !== null)
    );
  };

  async function waitFor(
    assetId: string,
    condition: (history: AssetHistory) => boolean,
    what: string,
    timeoutMs = 3 * 60_000,
  ): Promise<AssetHistory> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const history = await e2e.api.history(assetId);
      if (condition(history)) return history;
      if (history.asset.status === 'failed') {
        throw new Error(
          `Failed instead (${what}): ${JSON.stringify(history.jobs[0])}`,
        );
      }
      if (Date.now() > deadline)
        throw new Error(`Timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  it('mid-download: the cut read is retried and the video is processed', async () => {
    await addToxic({
      name: 'cut-downloads',
      type: 'limit_data',
      stream: 'downstream',
      attributes: { bytes: 256 * 1024 },
    });
    const { assetId } = await e2e.api.upload({
      type: 'video',
      fileName: 'flaky-download.mp4',
      contentType: 'video/mp4',
      bytes: video({ seconds: 12, size: '1280x720', bitrate: '5M' }),
    });

    await waitFor(assetId, failedAttempt, 'a failed attempt');
    await removeToxic('cut-downloads');

    const asset = await e2e.api.waitForStatus(
      assetId,
      ['ready', 'failed'],
      6 * 60_000,
    );
    expect(asset).toMatchObject({ status: 'ready', errorCode: null });
  });

  it('mid-upload: the cut segment upload is retried and the video is processed', async () => {
    const { assetId } = await e2e.api.upload({
      type: 'video',
      fileName: 'flaky-upload.mp4',
      contentType: 'video/mp4',
      bytes: video({ seconds: 12, size: '1280x720', bitrate: '5M' }),
    });
    // Once a rendition is encoding: its segments go up next.
    await waitFor(
      assetId,
      (h) => (h.jobs[0]?.tasks ?? []).some((t) => t.status === 'running'),
      'a running rendition',
    );
    await addToxic({
      name: 'cut-uploads',
      type: 'limit_data',
      stream: 'upstream',
      attributes: { bytes: 64 * 1024 },
    });

    await waitFor(assetId, failedAttempt, 'a failed attempt');
    await removeToxic('cut-uploads');

    const asset = await e2e.api.waitForStatus(
      assetId,
      ['ready', 'failed'],
      6 * 60_000,
    );
    expect(asset).toMatchObject({ status: 'ready', errorCode: null });
  });
});
