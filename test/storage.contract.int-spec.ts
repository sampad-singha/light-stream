/**
 * StoragePort contract suite. Provider-neutral: it runs against MinIO by default and against
 * R2 or S3 by changing STORAGE_* / TEST_STORAGE_* env vars only (docs/storage-providers.md).
 * Every object it writes lives under a per-run prefix that is deleted afterwards.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { Test, type TestingModule } from '@nestjs/testing';
import { CoreModule } from '../src/common/core.module.js';
import {
  InvalidStorageRequestError,
  MultipartUploadNotFoundError,
  ObjectNotFoundError,
} from '../src/common/storage/storage.errors.js';
import {
  IMMUTABLE_CACHE_CONTROL,
  PRIVATE_CACHE_CONTROL,
  StoragePort,
  type BucketRole,
} from '../src/common/storage/storage.port.js';
import { AppConfigModule } from '../src/config/config.module.js';
import { StorageModule } from '../src/lib/storage/storage.module.js';

const RUN = `contract-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}/`;
const MiB = 1024 * 1024;
/** Smallest size S3-compatible stores accept for a multipart part other than the last. */
const MIN_PART = 5 * MiB;

const key = (name: string) => `${RUN}${name}`;
const sha256 = (data: Buffer) =>
  createHash('sha256').update(data).digest('hex');
/** Query parameters that would make a provider enforce a checksum the browser cannot match. */
const checksumParams = (url: string) =>
  [...new URL(url).searchParams.keys()].filter((name) =>
    /checksum/i.test(name),
  );
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe('StoragePort contract', () => {
  let moduleRef: TestingModule;
  let storage: StoragePort;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppConfigModule, CoreModule, StorageModule],
    }).compile();
    await moduleRef.init();
    storage = moduleRef.get(StoragePort);
  });

  afterAll(async () => {
    for (const bucket of ['originals', 'outputs'] as BucketRole[]) {
      await storage?.deletePrefix({ bucket, prefix: RUN });
    }
    await moduleRef?.close();
  });

  it('reaches every configured bucket', async () => {
    await expect(storage.checkHealth()).resolves.toBeUndefined();
  });

  describe('presigned single PUT', () => {
    const body = Buffer.from('%PDF-1.7 contract test body');
    const presign = (
      name: string,
      overrides: { expiresInSeconds?: number } = {},
    ) =>
      storage.presignPut({
        bucket: 'originals',
        key: key(name),
        contentType: 'application/pdf',
        contentLength: body.length,
        expiresInSeconds: overrides.expiresInSeconds ?? 300,
      });

    it('accepts the declared type and size, and signs both', async () => {
      const req = await presign('single/ok.pdf');

      const signed = new URL(req.url).searchParams.get('X-Amz-SignedHeaders');
      expect(signed?.split(';')).toEqual(
        expect.arrayContaining(['content-length', 'content-type', 'host']),
      );
      expect(checksumParams(req.url)).toEqual([]);
      expect(req.method).toBe('PUT');
      expect(req.expiresAt.getTime()).toBeGreaterThan(Date.now() + 290_000);

      const res = await fetch(req.url, {
        method: 'PUT',
        headers: req.headers,
        body,
      });
      expect(res.status).toBe(200);

      expect(
        await storage.headObject({
          bucket: 'originals',
          key: key('single/ok.pdf'),
        }),
      ).toMatchObject({
        sizeBytes: body.length,
        contentType: 'application/pdf',
      });
    });

    it('rejects a body of another size', async () => {
      const req = await presign('single/wrong-size.pdf');

      const res = await fetch(req.url, {
        method: 'PUT',
        headers: req.headers,
        body: Buffer.concat([body, Buffer.from('extra')]),
      });

      expect(res.status).toBe(403);
      expect(
        await storage.headObject({
          bucket: 'originals',
          key: key('single/wrong-size.pdf'),
        }),
      ).toBeNull();
    });

    it('rejects another content type', async () => {
      const req = await presign('single/wrong-type.pdf');

      const res = await fetch(req.url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/x-msdownload' },
        body,
      });

      expect(res.status).toBe(403);
    });

    it('rejects an expired URL', async () => {
      const req = await presign('single/expired.pdf', { expiresInSeconds: 1 });
      await sleep(2_500);

      const res = await fetch(req.url, {
        method: 'PUT',
        headers: req.headers,
        body,
      });

      expect(res.status).toBe(403);
    });

    it.each([0, -1, 1.5, 7 * 24 * 3600 + 1])(
      'refuses a lifetime of %s seconds',
      async (ttl) => {
        await expect(
          presign('single/ttl.pdf', { expiresInSeconds: ttl }),
        ).rejects.toBeInstanceOf(InvalidStorageRequestError);
      },
    );
  });

  describe('multipart upload', () => {
    it('uploads parts through presigned URLs and completes from the stored parts list', async () => {
      const objectKey = key('multipart/video.mp4');
      const loc = { bucket: 'originals' as const, key: objectKey };
      const part1 = randomBytes(MIN_PART);
      const part2 = Buffer.from('the last part may be small');

      const { uploadId } = await storage.createMultipartUpload({
        ...loc,
        contentType: 'video/mp4',
      });
      const urls = await storage.presignUploadParts({
        ...loc,
        uploadId,
        partNumbers: [1, 2],
        expiresInSeconds: 300,
      });
      expect(urls.map((u) => u.partNumber)).toEqual([1, 2]);
      expect(urls.flatMap((u) => checksumParams(u.url))).toEqual([]);

      for (const [i, data] of [part1, part2].entries()) {
        const res = await fetch(urls[i]!.url, { method: 'PUT', body: data });
        expect(res.status).toBe(200);
      }

      const parts = await storage.listUploadedParts({ ...loc, uploadId });
      expect(parts).toEqual([
        { partNumber: 1, etag: expect.any(String), sizeBytes: part1.length },
        { partNumber: 2, etag: expect.any(String), sizeBytes: part2.length },
      ]);

      await storage.completeMultipartUpload({ ...loc, uploadId, parts });

      const head = await storage.headObject(loc);
      expect(head).toMatchObject({
        sizeBytes: part1.length + part2.length,
        contentType: 'video/mp4',
        cacheControl: PRIVATE_CACHE_CONTROL,
      });
      const whole = await readAll(await storage.getObjectStream(loc));
      expect(sha256(whole)).toBe(sha256(Buffer.concat([part1, part2])));

      // Completing twice is detectable, so a retried completion can check the object instead.
      await expect(
        storage.completeMultipartUpload({ ...loc, uploadId, parts }),
      ).rejects.toBeInstanceOf(MultipartUploadNotFoundError);
    });

    it('signs any batch of part numbers on demand', async () => {
      const loc = {
        bucket: 'originals' as const,
        key: key('multipart/batch.bin'),
      };
      const { uploadId } = await storage.createMultipartUpload({
        ...loc,
        contentType: 'application/octet-stream',
      });

      const urls = await storage.presignUploadParts({
        ...loc,
        uploadId,
        partNumbers: [7, 8, 9],
        expiresInSeconds: 60,
      });

      expect(
        urls.map((u) => Number(new URL(u.url).searchParams.get('partNumber'))),
      ).toEqual([7, 8, 9]);
      await storage.abortMultipartUpload({ ...loc, uploadId });
    });

    it.each([0, 10_001, 2.5])('refuses part number %s', async (partNumber) => {
      await expect(
        storage.presignUploadParts({
          bucket: 'originals',
          key: key('multipart/bad.bin'),
          uploadId: 'irrelevant',
          partNumbers: [partNumber],
          expiresInSeconds: 60,
        }),
      ).rejects.toBeInstanceOf(InvalidStorageRequestError);
    });

    it('aborts idempotently, after which the upload is gone', async () => {
      const loc = {
        bucket: 'originals' as const,
        key: key('multipart/abandoned.bin'),
      };
      const { uploadId } = await storage.createMultipartUpload({
        ...loc,
        contentType: 'application/octet-stream',
      });
      const [url] = await storage.presignUploadParts({
        ...loc,
        uploadId,
        partNumbers: [1],
        expiresInSeconds: 60,
      });
      await fetch(url!.url, { method: 'PUT', body: Buffer.from('partial') });

      await storage.abortMultipartUpload({ ...loc, uploadId });
      await storage.abortMultipartUpload({ ...loc, uploadId });

      await expect(
        storage.listUploadedParts({ ...loc, uploadId }),
      ).rejects.toBeInstanceOf(MultipartUploadNotFoundError);
      expect(await storage.headObject(loc)).toBeNull();
    });

    it('aborts every upload for one exact key, including unrecorded ones', async () => {
      const loc = {
        bucket: 'originals' as const,
        key: key('multipart/orphans/source'),
      };
      const sibling = {
        bucket: 'originals' as const,
        key: key('multipart/orphans/source-2'),
      };
      const start = (l: typeof loc) =>
        storage.createMultipartUpload({
          ...l,
          contentType: 'application/octet-stream',
        });
      const first = await start(loc);
      const second = await start(loc);
      const other = await start(sibling);

      expect(await storage.abortAllMultipartUploads(loc)).toBe(2);
      expect(await storage.abortAllMultipartUploads(loc)).toBe(0);

      for (const { uploadId } of [first, second]) {
        await expect(
          storage.listUploadedParts({ ...loc, uploadId }),
        ).rejects.toBeInstanceOf(MultipartUploadNotFoundError);
      }
      // A key that only starts with the same characters is left alone.
      await expect(
        storage.listUploadedParts({ ...sibling, uploadId: other.uploadId }),
      ).resolves.toEqual([]);
      await storage.abortMultipartUpload({
        ...sibling,
        uploadId: other.uploadId,
      });
    });
  });

  describe('objects', () => {
    it('reports a missing object as null on head and as ObjectNotFoundError on read', async () => {
      const loc = { bucket: 'outputs' as const, key: key('objects/missing') };

      expect(await storage.headObject(loc)).toBeNull();
      await expect(storage.getObjectStream(loc)).rejects.toBeInstanceOf(
        ObjectNotFoundError,
      );
    });

    it('writes outputs as immutable by default and reads them back', async () => {
      const loc = {
        bucket: 'outputs' as const,
        key: key('objects/master.m3u8'),
      };

      await storage.putObject({
        ...loc,
        body: '#EXTM3U\n',
        contentType: 'application/vnd.apple.mpegurl',
      });

      expect(await storage.headObject(loc)).toMatchObject({
        sizeBytes: 8,
        contentType: 'application/vnd.apple.mpegurl',
        cacheControl: IMMUTABLE_CACHE_CONTROL,
      });
      expect(await text(await storage.getObjectStream(loc))).toBe('#EXTM3U\n');
    });

    it('writes originals as private by default, and honours an explicit Cache-Control', async () => {
      const original = {
        bucket: 'originals' as const,
        key: key('objects/original'),
      };
      const custom = { bucket: 'outputs' as const, key: key('objects/custom') };

      await storage.putObject({
        ...original,
        body: Buffer.from('x'),
        contentType: 'text/plain',
      });
      await storage.putObject({
        ...custom,
        body: 'y',
        contentType: 'text/plain',
        cacheControl: 'no-cache',
      });

      expect((await storage.headObject(original))?.cacheControl).toBe(
        PRIVATE_CACHE_CONTROL,
      );
      expect((await storage.headObject(custom))?.cacheControl).toBe('no-cache');
    });

    it('streams a large body of unknown length (multipart under the hood)', async () => {
      const loc = { bucket: 'outputs' as const, key: key('objects/large.bin') };
      const chunks = [
        randomBytes(4 * MiB),
        randomBytes(4 * MiB),
        randomBytes(4 * MiB),
        randomBytes(100),
      ];

      await storage.putObject({
        ...loc,
        body: Readable.from(chunks),
        contentType: 'application/octet-stream',
      });

      const head = await storage.headObject(loc);
      expect(head?.sizeBytes).toBe(12 * MiB + 100);
      expect(sha256(await readAll(await storage.getObjectStream(loc)))).toBe(
        sha256(Buffer.concat(chunks)),
      );
    });

    it('uploads from a local file', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'storage-contract-'));
      try {
        const filePath = join(dir, 'poster.jpg');
        const data = randomBytes(2048);
        await writeFile(filePath, data);
        const loc = {
          bucket: 'outputs' as const,
          key: key('objects/poster.jpg'),
        };

        await storage.putFile({ ...loc, filePath, contentType: 'image/jpeg' });

        expect(await readAll(await storage.getObjectStream(loc))).toEqual(data);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('reads an inclusive byte range, or from an offset to the end', async () => {
      const loc = { bucket: 'outputs' as const, key: key('objects/range.txt') };
      await storage.putObject({
        ...loc,
        body: '0123456789',
        contentType: 'text/plain',
      });

      expect(
        await text(
          await storage.getObjectStream({
            ...loc,
            range: { start: 2, end: 5 },
          }),
        ),
      ).toBe('2345');
      expect(
        await text(
          await storage.getObjectStream({ ...loc, range: { start: 7 } }),
        ),
      ).toBe('789');
      await expect(
        storage.getObjectStream({ ...loc, range: { start: 5, end: 2 } }),
      ).rejects.toBeInstanceOf(InvalidStorageRequestError);
    });

    it('copies an object across buckets inside storage, with its own type and caching', async () => {
      const from = { bucket: 'originals' as const, key: key('copy/source') };
      const body = randomBytes(64 * 1024);
      await storage.putObject({
        ...from,
        body,
        contentType: 'application/octet-stream',
      });
      const to = {
        bucket: 'outputs' as const,
        key: key('copy/file/My File.pdf'),
      };

      await storage.copyObject({ from, to, contentType: 'application/pdf' });

      expect(await storage.headObject(to)).toMatchObject({
        sizeBytes: body.length,
        contentType: 'application/pdf',
        cacheControl: IMMUTABLE_CACHE_CONTROL,
      });
      expect(sha256(await readAll(await storage.getObjectStream(to)))).toBe(
        sha256(body),
      );
      // The source is untouched.
      expect(await storage.headObject(from)).toMatchObject({
        contentType: 'application/octet-stream',
        cacheControl: PRIVATE_CACHE_CONTROL,
      });
    });

    it('copies again over an existing copy (idempotent), and refuses a missing source', async () => {
      const from = { bucket: 'originals' as const, key: key('copy/again') };
      const to = { bucket: 'outputs' as const, key: key('copy/again-out') };
      await storage.putObject({
        ...from,
        body: 'v1',
        contentType: 'text/plain',
      });
      await storage.copyObject({ from, to, contentType: 'text/plain' });
      await storage.copyObject({
        from,
        to,
        contentType: 'text/plain',
        cacheControl: 'public, max-age=60',
      });

      expect(await storage.headObject(to)).toMatchObject({
        sizeBytes: 2,
        cacheControl: 'public, max-age=60',
      });
      await expect(
        storage.copyObject({
          from: { bucket: 'originals', key: key('copy/missing') },
          to,
          contentType: 'text/plain',
        }),
      ).rejects.toBeInstanceOf(ObjectNotFoundError);
    });

    it('presigns a GET that reads the object and byte ranges of it', async () => {
      const loc = { bucket: 'originals' as const, key: key('presign/get.bin') };
      await storage.putObject({
        ...loc,
        body: '0123456789',
        contentType: 'application/octet-stream',
      });

      const { url, expiresAt } = await storage.presignGet({
        ...loc,
        expiresInSeconds: 60,
      });

      expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
      const whole = await fetch(url);
      expect(await whole.text()).toBe('0123456789');
      const range = await fetch(url, { headers: { Range: 'bytes=3-5' } });
      expect(range.status).toBe(206);
      expect(await range.text()).toBe('345');
      await expect(
        storage.presignGet({ ...loc, expiresInSeconds: 0 }),
      ).rejects.toBeInstanceOf(InvalidStorageRequestError);
    });

    it('lists by prefix with sizes', async () => {
      await storage.putObject({
        bucket: 'outputs',
        key: key('list/a.txt'),
        body: 'aa',
        contentType: 'text/plain',
      });
      await storage.putObject({
        bucket: 'outputs',
        key: key('list/sub/b.txt'),
        body: 'bbb',
        contentType: 'text/plain',
      });

      const listed = [];
      for await (const o of storage.list({
        bucket: 'outputs',
        prefix: key('list/'),
      }))
        listed.push(o);

      const byKey = (a: { key: string }, b: { key: string }) =>
        a.key.localeCompare(b.key);
      expect(listed.sort(byKey).map((o) => [o.key, o.sizeBytes])).toEqual([
        [key('list/a.txt'), 2],
        [key('list/sub/b.txt'), 3],
      ]);
    });

    it('lists the folders one level down, not the objects in them', async () => {
      for (const name of [
        'folders/a/1.txt',
        'folders/a/deep/2.txt',
        'folders/b/3.txt',
        'folders/top.txt',
      ]) {
        await storage.putObject({
          bucket: 'outputs',
          key: key(name),
          body: 'x',
          contentType: 'text/plain',
        });
      }

      const folders = [];
      for await (const f of storage.listFolders({
        bucket: 'outputs',
        prefix: key('folders/'),
      }))
        folders.push(f);

      expect(folders.sort()).toEqual([key('folders/a/'), key('folders/b/')]);
    });

    it('deletes one object idempotently', async () => {
      const loc = { bucket: 'outputs' as const, key: key('objects/delete-me') };
      await storage.putObject({ ...loc, body: 'x', contentType: 'text/plain' });

      await storage.deleteObject(loc);
      await storage.deleteObject(loc);

      expect(await storage.headObject(loc)).toBeNull();
    });
  });

  describe('deletePrefix', () => {
    it('deletes everything under the prefix and nothing that merely shares its spelling', async () => {
      const put = (name: string) =>
        storage.putObject({
          bucket: 'outputs',
          key: key(name),
          body: name,
          contentType: 'text/plain',
        });
      await Promise.all([put('del/a'), put('del/b/c'), put('delX/keep')]);

      const deleted = await storage.deletePrefix({
        bucket: 'outputs',
        prefix: key('del/'),
      });

      expect(deleted).toBe(2);
      expect(
        await storage.headObject({ bucket: 'outputs', key: key('del/a') }),
      ).toBeNull();
      expect(
        await storage.headObject({ bucket: 'outputs', key: key('delX/keep') }),
      ).not.toBeNull();
    });

    it('pages through more than one listing page and delete batch (1000 keys)', async () => {
      const names = Array.from(
        { length: 1005 },
        (_, i) => `bulk/${String(i).padStart(4, '0')}`,
      );
      for (let i = 0; i < names.length; i += 50) {
        await Promise.all(
          names.slice(i, i + 50).map((name) =>
            storage.putObject({
              bucket: 'outputs',
              key: key(name),
              body: '',
              contentType: 'text/plain',
            }),
          ),
        );
      }

      const deleted = await storage.deletePrefix({
        bucket: 'outputs',
        prefix: key('bulk/'),
      });

      expect(deleted).toBe(1005);
      const left = [];
      for await (const o of storage.list({
        bucket: 'outputs',
        prefix: key('bulk/'),
      }))
        left.push(o);
      expect(left).toHaveLength(0);
    });

    it.each(['', '/', 'no-trailing-slash', '/absolute/'])(
      'refuses the prefix "%s"',
      async (prefix) => {
        await expect(
          storage.deletePrefix({ bucket: 'outputs', prefix }),
        ).rejects.toBeInstanceOf(InvalidStorageRequestError);
      },
    );

    it('returns 0 for an empty prefix', async () => {
      expect(
        await storage.deletePrefix({
          bucket: 'outputs',
          prefix: key('nothing-here/'),
        }),
      ).toBe(0);
    });
  });
});
