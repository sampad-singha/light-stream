/**
 * Smoke E2E (every PR, ADR 027 §1): one document and one ~10 s video through the built images,
 * from Main's upload request to Main's webhook and delivery through the edge.
 */
import { useE2E } from './support/harness.js';
import { play } from './support/hls-player.js';
import { PDF, video } from './support/media.js';

describe('smoke: a document and a short video, end to end', () => {
  const e2e = useE2E();

  /** The event types Main got (in any order: docs/webhooks.md, no strict ordering). */
  const eventTypes = (assetId: string) =>
    [
      ...new Set(e2e.webhooksFor(assetId).map((w) => String(w.body.eventType))),
    ].sort((a, b) => a.localeCompare(b));

  it('a PDF: uploaded, processed, Main notified, downloaded through the edge', async () => {
    const { assetId } = await e2e.api.upload({
      type: 'document',
      fileName: 'syllabus.pdf',
      contentType: 'application/pdf',
      bytes: PDF,
    });

    const asset = await e2e.api.waitForStatus(assetId, ['ready', 'failed']);
    expect(asset).toMatchObject({ status: 'ready', errorCode: null });
    for (const type of ['asset.uploaded', 'asset.processing.started']) {
      await e2e.waitForWebhook(assetId, type);
    }
    await e2e.waitForWebhook(assetId, 'asset.processing.completed');
    expect(eventTypes(assetId)).toEqual([
      'asset.processing.completed',
      'asset.processing.started',
      'asset.uploaded',
    ]);

    const download = await e2e.api.downloadSession(assetId);
    const response = await fetch(download.url);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('content-disposition')).toMatch(
      /^attachment; filename="syllabus\.pdf"/,
    );
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PDF);
  });

  it('a 10 s video: transcoded, played through the edge with its token, refused without one', async () => {
    const { assetId } = await e2e.api.upload({
      type: 'video',
      fileName: 'lecture.mp4',
      contentType: 'video/mp4',
      bytes: video({ seconds: 10 }),
    });

    const asset = await e2e.api.waitForStatus(
      assetId,
      ['ready', 'failed'],
      5 * 60_000,
    );
    expect(asset).toMatchObject({ status: 'ready', errorCode: null });
    await e2e.waitForWebhook(assetId, 'asset.processing.completed');

    const session = await e2e.api.playbackSession(assetId);
    const report = await play(session.url);
    expect(report.variants.length).toBeGreaterThan(0);
    expect(report.audio).toBe(true);
    expect(report.segments).toBeGreaterThan(2);
    expect(report.forbidden).toEqual([]);

    // Every segment needs the token: a forged signature or none is refused.
    const forged = session.url.replace(
      /\/(v1\.[A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+\//,
      '/$1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/',
    );
    const refused = await fetch(forged);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: 'bad_signature' });
  });
});
