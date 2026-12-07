/**
 * Failure scenario (README §12, ADR 016): an upload is abandoned. The E2E stack's sessions
 * live 60 s (+ 5 s grace; production: 24 h + 5 min) and the expiry sweep runs every 5 s.
 * Expected: the asset becomes `expired`, Main gets `asset.expired`, the partial multipart
 * upload is aborted and nothing stays in the originals bucket.
 */
import {
  ListObjectsV2Command,
  ListPartsCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { useE2E } from '../support/harness.js';
import { video } from '../support/media.js';

describe('failure: an abandoned upload', () => {
  const e2e = useE2E();
  const s3 = new S3Client({
    endpoint: e2e.settings.storage.endpoint,
    region: e2e.settings.storage.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: e2e.settings.storage.accessKeyId,
      secretAccessKey: e2e.settings.storage.secretAccessKey,
    },
  });
  afterAll(() => s3.destroy());

  it('expires the session, aborts the partial upload and tells Main', async () => {
    const bytes = video({ seconds: 12, size: '1280x720', bitrate: '5M' });
    const multipart = await e2e.api.createUpload({
      type: 'video',
      fileName: 'never-finished.mp4',
      contentType: 'video/mp4',
      sizeBytes: bytes.length,
    });
    if (multipart.upload.mode !== 'multipart')
      throw new Error('Expected multipart');
    // The browser uploads the first part, then the tab is closed.
    const { parts } = await e2e.api.expect<{ parts: { url: string }[] }>(
      200,
      'POST',
      `/uploads/${multipart.uploadId}/parts`,
      { body: { partNumbers: [1] } },
    );
    const part = await fetch(parts[0]!.url, {
      method: 'PUT',
      body: new Uint8Array(bytes.subarray(0, multipart.upload.partSizeBytes)),
    });
    expect(part.status).toBe(200);
    // And one whose PUT never happened at all.
    const neverPut = await e2e.api.createUpload({
      type: 'document',
      fileName: 'never-sent.pdf',
      contentType: 'application/pdf',
      sizeBytes: 1000,
    });
    // The object and the multipart upload, as the browser's part URL names them.
    const partUrl = new URL(parts[0]!.url);
    const key = decodeURIComponent(
      partUrl.pathname.split('/').slice(2).join('/'),
    );
    const uploadId = partUrl.searchParams.get('uploadId')!;
    expect(await storedParts(key, uploadId)).toBe(1);

    for (const { assetId } of [multipart, neverPut]) {
      const asset = await e2e.api.waitForStatus(
        assetId,
        ['expired'],
        3 * 60_000,
      );
      expect(asset.status).toBe('expired');
      await e2e.waitForWebhook(assetId, 'asset.expired');
    }
    expect(await storedParts(key, uploadId)).toBe('aborted');
    const left = await s3.send(
      new ListObjectsV2Command({
        Bucket: e2e.settings.storage.originals,
        Prefix: key,
      }),
    );
    expect(left.KeyCount ?? 0).toBe(0);
    // Completing now is refused: the session is closed.
    const late = await e2e.api.call(
      'POST',
      `/uploads/${multipart.uploadId}/complete`,
    );
    expect(late.status).toBe(409);
  });

  /** Parts stored for the multipart upload, or 'aborted' once storage no longer has it. */
  async function storedParts(
    key: string,
    uploadId: string,
  ): Promise<number | 'aborted'> {
    try {
      const listed = await s3.send(
        new ListPartsCommand({
          Bucket: e2e.settings.storage.originals,
          Key: key,
          UploadId: uploadId,
        }),
      );
      return listed.Parts?.length ?? 0;
    } catch (error) {
      if (
        error instanceof S3ServiceException &&
        error.name === 'NoSuchUpload'
      ) {
        return 'aborted';
      }
      throw error;
    }
  }
});
