/**
 * Full E2E flows (nightly and before a release, ADR 027 §1): every asset type through the
 * built images, from Main's upload to delivery through the edge, plus a disguised file and a
 * deletion.
 */
import { createHash } from 'node:crypto';
import { useE2E } from './support/harness.js';
import { play } from './support/hls-player.js';
import { PDF, png, video, zip } from './support/media.js';

const sha256 = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');

describe('full flows: video, document, image and file', () => {
  const e2e = useE2E();

  it('a video above the multipart threshold: every rendition plays, with its poster', async () => {
    const bytes = video({ seconds: 12, size: '1280x720', bitrate: '5M' });
    expect(bytes.length).toBeGreaterThan(5 * 1024 * 1024);
    const created = await e2e.api.upload({
      type: 'video',
      fileName: 'Week 1 — Introduction.mp4',
      contentType: 'video/mp4',
      bytes,
    });
    expect(created.upload.mode).toBe('multipart');

    const asset = await e2e.api.waitForStatus(
      created.assetId,
      ['ready', 'failed'],
      8 * 60_000,
    );
    expect(asset).toMatchObject({ status: 'ready', profileVersion: 1 });
    await e2e.waitForWebhook(created.assetId, 'asset.processing.completed');

    const session = await e2e.api.playbackSession(created.assetId);
    const first = await play(session.url);
    expect(first.variants.length).toBeGreaterThanOrEqual(2);
    for (let variant = 1; variant < first.variants.length; variant++) {
      const report = await play(session.url, { variant });
      expect(report.segments).toBeGreaterThan(0);
    }

    const poster = await e2e.api.viewSession(created.assetId);
    const response = await fetch(poster.url);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
  });

  it('an image: served inline with its resized variants', async () => {
    const bytes = await png(1600, 900);
    const { assetId } = await e2e.api.upload({
      type: 'image',
      fileName: 'diagram.png',
      contentType: 'image/png',
      bytes,
    });

    expect(
      await e2e.api.waitForStatus(assetId, ['ready', 'failed']),
    ).toMatchObject({
      status: 'ready',
      detectedContentType: 'image/png',
    });
    const view = await e2e.api.viewSession(assetId);
    const original = await fetch(view.url);
    expect(original.status).toBe(200);
    expect(original.headers.get('content-disposition')).toBe('inline');
    expect(sha256(Buffer.from(await original.arrayBuffer()))).toBe(
      sha256(bytes),
    );
    expect(view.variants.length).toBeGreaterThan(0);
    for (const variant of view.variants) {
      const response = await fetch(variant.url);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/webp');
    }
  });

  it('a generic file: downloaded under the name Main chose', async () => {
    const bytes = zip();
    const { assetId } = await e2e.api.upload({
      type: 'file',
      fileName: 'materials.zip',
      contentType: 'application/zip',
      bytes,
    });

    expect(
      await e2e.api.waitForStatus(assetId, ['ready', 'failed']),
    ).toMatchObject({
      status: 'ready',
    });
    const download = await e2e.api.downloadSession(
      assetId,
      'Woche 1 – Material.zip',
    );
    const response = await fetch(download.url);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toContain(
      "filename*=UTF-8''Woche%201%20%E2%80%93%20Material.zip",
    );
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    // A download token is not a view token: the ZIP is never shown inline.
    const asView = download.url.replace('/download/', '/view/');
    expect((await fetch(asView)).status).toBe(404);
  });

  it('a disguised file fails on its bytes, and Main is told why', async () => {
    const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(4096, 0x90)]);
    const { assetId } = await e2e.api.upload({
      type: 'document',
      fileName: 'notes.pdf',
      contentType: 'application/pdf',
      bytes: exe,
    });

    const asset = await e2e.api.waitForStatus(assetId, ['ready', 'failed']);
    expect(asset.status).toBe('failed');
    expect(['TYPE_NOT_ALLOWED', 'UNSUPPORTED_FILE_TYPE']).toContain(
      asset.errorCode,
    );
    const failed = await e2e.waitForWebhook(assetId, 'asset.processing.failed');
    expect(failed.body.data).toMatchObject({ errorCode: asset.errorCode });
    // It failed on its first attempt: a retry can't fix the file (ADR 019).
    const history = await e2e.api.history(assetId);
    expect(history.jobs[0]).toMatchObject({ status: 'failed', attempts: 1 });
  });

  it('a deleted asset: Main is told, and the edge has nothing left to serve', async () => {
    const { assetId } = await e2e.api.upload({
      type: 'document',
      fileName: 'old.pdf',
      contentType: 'application/pdf',
      bytes: PDF,
    });
    await e2e.api.waitForStatus(assetId, ['ready']);
    const download = await e2e.api.downloadSession(assetId);
    expect((await fetch(download.url)).status).toBe(200);

    await e2e.api.expect(202, 'DELETE', `/assets/${assetId}`);
    await e2e.api.waitForStatus(assetId, ['deleted'], 3 * 60_000);
    await e2e.waitForWebhook(assetId, 'asset.deleted');
    // The token is still valid; the objects are gone.
    expect((await fetch(download.url)).status).toBe(404);
  });
});
