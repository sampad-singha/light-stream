/**
 * Failure scenario (README §12, ADR 023): a delivery token expires during playback. The E2E
 * stack issues play tokens for the video's duration + 5 s; the viewer pauses past that.
 * Expected: the edge answers 403 `expired`, the player renews through Main (which asks
 * Streaming for a new session), and playback continues from the same segment.
 */
import { useE2E } from '../support/harness.js';
import { play } from '../support/hls-player.js';
import { video } from '../support/media.js';

describe('failure: the token expires during playback', () => {
  const e2e = useE2E();

  it('gets 403, renews through Main and plays to the end', async () => {
    const { assetId } = await e2e.api.upload({
      type: 'video',
      fileName: 'paused.mp4',
      contentType: 'video/mp4',
      bytes: video({ seconds: 10 }),
    });
    await e2e.api.waitForStatus(assetId, ['ready'], 5 * 60_000);
    const session = await e2e.api.playbackSession(assetId);
    const expiresAt = Date.parse(session.expiresAt);
    expect(expiresAt - Date.now()).toBeLessThan(60_000);

    const report = await play(session.url, {
      renew: () => e2e.renewPlayback(assetId),
      // The viewer pauses after the first segment until the token has expired (+ the skew).
      beforeSegment: async (index) => {
        if (index !== 1) return;
        const wait = expiresAt + 2500 - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      },
    });

    expect(report.forbidden).toEqual(['expired']);
    expect(report.renewals).toBe(1);
    expect(report.segments).toBeGreaterThan(2);
    // The edge saw the refusal; the token never went into its log.
    expect(
      e2e.edge.requests.some((r) => r.status === 403 && r.error === 'expired'),
    ).toBe(true);
    expect(
      e2e.edge.requests.every((r) => !/v1\.[\w-]+\.[\w-]+/.test(r.path)),
    ).toBe(true);
  });
});
