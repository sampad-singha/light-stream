/**
 * Release check against the REAL staging edge (ADR 027 §7, docs/manual-checks.md): the
 * deployed Cloudflare Worker on its zone, reading the staging R2 outputs bucket. Opt-in:
 * skipped unless the E2E_EDGE_* and E2E_R2_* variables are set (vitest.config.edge-live.ts).
 *
 * It puts a small HLS set under a fresh asset id in the bucket, then checks through the
 * edge: playback with a token, the edge cache (a second viewer's token hits the same entry),
 * a byte range, an expired token (403) and its renewal, and, when the KV variables are set,
 * the deny list (Streaming's own KV adapter writes a 2-minute block; the edge refuses the
 * asset within about a minute). Everything it wrote is deleted; the KV entry expires.
 */
import { randomBytes } from 'node:crypto';
import {
  DeleteObjectsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { ConfigService } from '@nestjs/config';
import { ulid } from 'ulid';
import type { Env } from '../src/config/env.schema.js';
import { signDeliveryToken } from '../src/lib/delivery/delivery-token.js';
import { CloudflareKvEdgeDenyList } from '../src/lib/edge/cloudflare-kv-edge-deny-list.js';

const env = (key: string) => process.env[key] ?? '';
const live = process.env.EDGE_LIVE === '1';
const withDenyList = live && !!env('E2E_EDGE_KV_NAMESPACE_ID');

describe.skipIf(!live)('the staging edge (real Cloudflare zone)', () => {
  const base = env('E2E_EDGE_BASE_URL').replace(/\/+$/, '');
  const bucket = env('E2E_R2_OUTPUTS_BUCKET') || env('E2E_R2_BUCKET');
  const assetId = `ast_${ulid()}`;
  const keys: string[] = [];
  const s3 = new S3Client({
    endpoint: env('E2E_R2_ENDPOINT'),
    region: 'auto',
    credentials: {
      accessKeyId: env('E2E_R2_ACCESS_KEY_ID'),
      secretAccessKey: env('E2E_R2_SECRET_ACCESS_KEY'),
    },
  });
  const segment = randomBytes(64 * 1024);

  const token = (exp: number, sid = 'live-check') =>
    signDeliveryToken(
      {
        aid: assetId,
        scp: 'play',
        pv: 1,
        exp,
        kid: env('E2E_EDGE_DELIVERY_KEY_ID'),
        sid,
      },
      env('E2E_EDGE_DELIVERY_SECRET'),
    );
  const now = () => Math.floor(Date.now() / 1000);
  const url = (tok: string, path: string) =>
    `${base}/play/${assetId}/v1/${tok}/${path}`;

  async function put(path: string, body: Buffer | string, contentType: string) {
    const key = `outputs/${assetId}/v1/${path}`;
    keys.push(key);
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  beforeAll(async () => {
    if (!/(test|dev|staging)/.test(bucket)) {
      throw new Error(
        `Refusing bucket "${bucket}": not a dev, test or staging bucket`,
      );
    }
    await put(
      'master.m3u8',
      '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n360p/index.m3u8\n',
      'application/vnd.apple.mpegurl',
    );
    await put(
      '360p/index.m3u8',
      '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4.0,\nseg_0.m4s\n#EXT-X-ENDLIST\n',
      'application/vnd.apple.mpegurl',
    );
    await put('360p/init.mp4', randomBytes(1024), 'video/mp4');
    await put('360p/seg_0.m4s', segment, 'video/iso.segment');
  });

  afterAll(async () => {
    if (keys.length > 0) {
      await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: keys.map((Key) => ({ Key })) },
        }),
      );
    }
    s3.destroy();
  });

  it('plays with a valid token; a second viewer is served from the edge cache', async () => {
    const first = await fetch(
      url(token(now() + 600, 'viewer-a'), '360p/seg_0.m4s'),
    );
    expect(first.status).toBe(200);
    expect(Buffer.from(await first.arrayBuffer())).toEqual(segment);

    // The cache key has no token: another viewer's token reaches the same entry.
    let status = '';
    for (let i = 0; i < 5 && status !== 'HIT'; i++) {
      const again = await fetch(
        url(token(now() + 600, `viewer-${i}`), '360p/seg_0.m4s'),
      );
      expect(again.status).toBe(200);
      status = again.headers.get('x-edge-cache') ?? '';
      await again.arrayBuffer();
    }
    expect(status).toBe('HIT');
    expect((await fetch(url(token(now() + 600), 'master.m3u8'))).status).toBe(
      200,
    );
  });

  it('answers a byte range with 206', async () => {
    const response = await fetch(url(token(now() + 600), '360p/seg_0.m4s'), {
      headers: { Range: 'bytes=0-99' },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(
      `bytes 0-99/${segment.length}`,
    );
  });

  it('refuses an expired token with 403; a renewed one plays on', async () => {
    const expired = await fetch(url(token(now() - 3600), '360p/seg_0.m4s'));
    expect(expired.status).toBe(403);
    expect(await expired.json()).toEqual({ error: 'expired' });
    const renewed = await fetch(url(token(now() + 600), '360p/seg_0.m4s'));
    expect(renewed.status).toBe(200);
  });

  it('refuses a forged signature and a token for another asset', async () => {
    const forged = token(now() + 600).replace(
      /\.[^.]+$/,
      '.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    );
    expect((await fetch(url(forged, 'master.m3u8'))).status).toBe(403);
    const other = signDeliveryToken(
      {
        aid: `ast_${ulid()}`,
        scp: 'play',
        pv: 1,
        exp: now() + 600,
        kid: env('E2E_EDGE_DELIVERY_KEY_ID'),
      },
      env('E2E_EDGE_DELIVERY_SECRET'),
    );
    expect((await fetch(url(other, 'master.m3u8'))).status).toBe(403);
  });

  it.skipIf(!withDenyList)(
    'refuses a blocked asset within about a minute (KV deny list)',
    async () => {
      const values: Partial<Record<keyof Env, unknown>> = {
        CLOUDFLARE_API_BASE_URL:
          env('E2E_CLOUDFLARE_API_BASE_URL') ||
          'https://api.cloudflare.com/client/v4',
        CLOUDFLARE_ACCOUNT_ID: env('E2E_CLOUDFLARE_ACCOUNT_ID'),
        CLOUDFLARE_KV_NAMESPACE_ID: env('E2E_EDGE_KV_NAMESPACE_ID'),
        CLOUDFLARE_KV_API_TOKEN: env('E2E_EDGE_KV_API_TOKEN'),
      };
      const config = {
        get: (key: keyof Env) => values[key],
      } as unknown as ConfigService<Env, true>;
      await new CloudflareKvEdgeDenyList(config).block({
        assetId,
        ttlMs: 2 * 60_000,
        reason: 'edge live check',
        blockedBy: 'edge.live-spec',
        at: new Date(),
      });

      const deadline = Date.now() + 150_000;
      for (;;) {
        const response = await fetch(url(token(now() + 600), 'master.m3u8'));
        if (response.status === 403) {
          expect(await response.json()).toEqual({ error: 'blocked' });
          return;
        }
        await response.arrayBuffer();
        if (Date.now() > deadline)
          throw new Error('The edge never refused the blocked asset');
        await new Promise((r) => setTimeout(r, 5000));
      }
    },
    200_000,
  );
});
