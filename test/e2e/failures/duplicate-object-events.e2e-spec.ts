/**
 * Failure scenario (README §12, ADR 017): the same object event arrives more than once (a
 * queue redelivery with the same message id, and a second notification with a new one), and
 * Main's complete call comes late. Expected: the inbox drops the duplicates, exactly one
 * processing job runs, and Main gets `asset.uploaded` once.
 */
import { useE2E } from '../support/harness.js';
import { PDF } from '../support/media.js';

describe('failure: duplicate object events', () => {
  const e2e = useE2E();

  it('confirms the upload once and runs one job', async () => {
    const created = await e2e.api.createUpload({
      type: 'document',
      fileName: 'event-only.pdf',
      contentType: 'application/pdf',
      sizeBytes: PDF.length,
    });
    if (created.upload.mode !== 'single') throw new Error('Expected one PUT');
    const put = await fetch(created.upload.url, {
      method: 'PUT',
      headers: created.upload.headers,
      body: new Uint8Array(PDF),
    });
    expect(put.status).toBe(200);
    // The object as R2 would announce it: bucket and key from the URL the browser used.
    const [, bucket, ...key] = new URL(created.upload.url).pathname.split('/');
    const event = {
      bucket: bucket!,
      key: key.join('/'),
      size: PDF.length,
      eTag: (put.headers.get('etag') ?? '').replaceAll('"', ''),
    };

    // No complete call from Main: the object events are the only trigger here.
    e2e.cloudflare.publishObjectCreated('msg-1', event);
    e2e.cloudflare.publishObjectCreated('msg-1', event);
    e2e.cloudflare.publishObjectCreated('msg-2', event);

    const asset = await e2e.api.waitForStatus(created.assetId, [
      'ready',
      'failed',
    ]);
    expect(asset.status).toBe('ready');
    // Main's late complete call changes nothing.
    expect((await e2e.api.complete(created.uploadId)).assetId).toBe(
      created.assetId,
    );

    await e2e.waitForWebhook(created.assetId, 'asset.processing.completed');
    const deadline = Date.now() + 30_000;
    while (e2e.cloudflare.pending > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(e2e.cloudflare.pending).toBe(0);
    const history = await e2e.api.history(created.assetId);
    expect(history.jobs).toHaveLength(1);
    const uploaded = e2e
      .webhooksFor(created.assetId)
      .filter((w) => w.body.eventType === 'asset.uploaded');
    expect(new Set(uploaded.map((w) => w.eventId)).size).toBe(1);
  });
});
