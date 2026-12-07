/**
 * Security check on every PR (ADR 027 §5), against the built images: no API response and no
 * webhook holds a storage key, a storage URL, a bucket name or a credential. The one
 * exception (ADR 016) is the presigned upload URLs in upload instructions, which must be
 * short-lived and name exactly the session's object. Route authentication is checked in
 * test/security.int-spec.ts.
 */
import { randomUUID } from 'node:crypto';
import { useE2E } from './support/harness.js';
import { PDF, png, video, zip } from './support/media.js';
import type { RecordedResponse } from './support/streaming-client.js';

describe('security: nothing secret in any response or webhook', () => {
  const e2e = useE2E();
  const UPLOAD_URL_TTL_SECONDS = 60; // docker-compose.e2e.yml

  /** Things that must never reach Main (or, through Main, a browser). */
  function forbidden(): [string, RegExp][] {
    const { storage, secrets } = e2e.settings;
    const literal = (s: string) =>
      new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return [
      ['originals bucket', literal(storage.originals)],
      ['outputs bucket', literal(storage.outputs)],
      ['an original key', /originals\/(video|document|image|file)\/ast_/],
      ['an output key', /outputs\/ast_/],
      [
        'a storage endpoint',
        /minio:9000|toxiproxy:9000|127\.0\.0\.1:47000|localhost:47000/,
      ],
      ['a presigned query', /X-Amz-/i],
      ['the storage credential', /minioadmin/],
      ['the webhook secret', literal(secrets.webhook)],
      ['the delivery signing secret', literal(secrets.delivery)],
      ['the Cloudflare API token', literal(secrets.cloudflareToken)],
      ['a database URL', /postgres(ql)?:\/\//],
      ['a Redis URL', /rediss?:\/\//],
      ['a stack trace', /\bat [\w$.<>]+ \(.*:\d+:\d+\)/],
    ];
  }

  /** Upload instructions may hold presigned URLs (ADR 016): checked, then taken out. */
  function withoutUploadUrls(response: RecordedResponse): string {
    const isInstructions =
      response.status < 300 &&
      (response.path === '/uploads' ||
        /^\/uploads\/upl_\w+\/(parts|url)$/.test(response.path));
    if (!isInstructions) return `${response.headers}\n${response.text}`;
    const body = JSON.parse(response.text) as Record<string, unknown>;
    const urls: { url: string }[] = [];
    if (response.path === '/uploads') {
      const upload = body.upload as { mode: string; url?: string };
      if (upload.mode === 'single') urls.push(upload as { url: string });
    } else if (response.path.endsWith('/parts')) {
      urls.push(...(body.parts as { url: string }[]));
    } else {
      urls.push(body as { url: string });
    }
    for (const holder of urls) {
      const url = new URL(holder.url);
      expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(
        UPLOAD_URL_TTL_SECONDS,
      );
      expect(url.pathname).toMatch(
        new RegExp(
          `^/${e2e.settings.storage.originals}/originals/(video|document|image|file)/ast_[0-9A-Z]{26}/source$`,
        ),
      );
      holder.url = '<presigned upload URL>';
    }
    return `${response.headers}\n${JSON.stringify(body)}`;
  }

  it('drives every route with real assets and finds nothing', async () => {
    const api = e2e.api;
    const uploads = await Promise.all([
      api.upload({
        type: 'document',
        fileName: 'a.pdf',
        contentType: 'application/pdf',
        bytes: PDF,
      }),
      api.upload({
        type: 'image',
        fileName: 'b.png',
        contentType: 'image/png',
        bytes: await png(640, 480),
      }),
      api.upload({
        type: 'file',
        fileName: 'c.zip',
        contentType: 'application/zip',
        bytes: zip(),
      }),
      api.upload({
        type: 'video',
        fileName: 'd.mp4',
        contentType: 'video/mp4',
        bytes: video({ seconds: 10 }),
      }),
    ]);
    const [doc, image, file, clip] = uploads.map((u) => u.assetId) as [
      string,
      string,
      string,
      string,
    ];
    for (const id of [doc, image, file, clip]) {
      await api.waitForStatus(id, ['ready'], 5 * 60_000);
    }
    // A multipart session, and a renewed single-PUT URL.
    const big = await api.createUpload({
      type: 'video',
      fileName: 'big.mp4',
      contentType: 'video/mp4',
      sizeBytes: 12 * 1024 * 1024,
    });
    await api.call('POST', `/uploads/${big.uploadId}/parts`, {
      body: { partNumbers: [1, 2, 3] },
    });
    const single = await api.createUpload({
      type: 'document',
      fileName: 'later.pdf',
      contentType: 'application/pdf',
      sizeBytes: PDF.length,
    });
    await api.call('POST', `/uploads/${single.uploadId}/url`);
    // Main's everyday calls.
    for (const id of [doc, image, file, clip])
      await api.call('GET', `/assets/${id}`);
    await api.call('POST', '/assets/batch-get', {
      body: { assetIds: [doc, image, file, clip] },
    });
    await api.call('POST', `/assets/${doc}/attach`, {
      body: { refType: 'lesson', refId: 'l-1' },
    });
    await api.call('POST', `/assets/${doc}/detach`, {
      body: { refType: 'lesson', refId: 'l-1' },
    });
    await api.call('POST', '/playback-sessions', { body: { assetId: clip } });
    await api.call('POST', '/view-sessions', { body: { assetId: image } });
    await api.call('POST', '/view-sessions', { body: { assetId: clip } });
    await api.call('POST', '/download-sessions', { body: { assetId: file } });
    await api.call('GET', '/openapi.json');
    // Admin views.
    const admin = { scope: 'streaming:admin' };
    for (const id of [doc, clip])
      await api.call('GET', `/admin/assets/${id}/history`, admin);
    await api.call('GET', '/admin/assets?status=ready', admin);
    await api.call('GET', '/admin/outbox', admin);
    await api.call('GET', '/admin/maintenance', admin);
    await api.call('GET', '/admin/queues', admin);
    await api.call('POST', '/admin/events/replay', {
      ...admin,
      body: { assetId: doc, dryRun: true },
    });
    // Errors: validation, not found, conflicts, a wrong state.
    await api.call('GET', '/assets/not-an-id');
    await api.call('GET', '/assets/ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW');
    await api.call('POST', `/uploads/${single.uploadId}/complete`);
    await api.call('POST', `/uploads/${big.uploadId}/complete`);
    await api.call('POST', `/assets/${doc}/retry`, admin);
    await api.call('POST', '/playback-sessions', { body: { assetId: doc } });
    await api.call('POST', '/uploads', {
      body: {
        assetType: 'video',
        fileName: 'x.exe',
        contentType: 'application/x-msdownload',
        sizeBytes: 10,
      },
      headers: { 'idempotency-key': randomUUID() },
    });
    await api.call('DELETE', `/assets/${image}`);

    expect(api.log.length).toBeGreaterThan(35);
    const findings: string[] = [];
    for (const response of api.log) {
      const text = withoutUploadUrls(response);
      for (const [what, pattern] of forbidden()) {
        if (pattern.test(text)) {
          findings.push(
            `${response.method} ${response.path} (${response.status}): ${what}`,
          );
        }
      }
    }
    for (const webhook of e2e.main.received) {
      for (const [what, pattern] of forbidden()) {
        if (pattern.test(webhook.rawBody)) {
          findings.push(`webhook ${String(webhook.body.eventType)}: ${what}`);
        }
      }
    }
    expect(findings).toEqual([]);
    // Every webhook was signed with the current key and verified by Main.
    expect(e2e.main.received.length).toBeGreaterThan(8);
    expect(e2e.main.received.every((w) => w.verified.ok)).toBe(true);
  });
});
