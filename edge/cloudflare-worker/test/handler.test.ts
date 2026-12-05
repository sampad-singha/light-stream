import {
  createExecutionContext,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/config.js';
import { denyListKey } from '../src/deny-list.js';
import { handle } from '../src/index.js';
import { PREVIOUS, sign, VECTORS } from './support/sign.js';

const HOST = 'https://media.example.test';
const LMS = 'https://lms.example.test';
const NOW = VECTORS.verification[0]!.now; // unix seconds
const AT = NOW * 1000;
const HOUR = 3600;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let counter = 0;

/** A fresh asset id per test, so edge-cache entries never leak between tests. */
function newAsset(): string {
  const n = counter++;
  return `ast_01JDQ8Z5K3M4N5P6Q7R8S9T0${CROCKFORD[(n >> 5) % 32]}${CROCKFORD[n % 32]}`;
}

async function call(
  path: string,
  init: RequestInit = {},
  atMs = AT,
  testEnv: Env = env,
): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await handle(
    new Request(`${HOST}${path}`, init),
    testEnv,
    ctx,
    atMs,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

const playToken = (aid: string, exp = NOW + 3 * HOUR, extra: object = {}) =>
  sign({ aid, scp: 'play', pv: 1, exp, ...extra });

async function seedVideo(aid: string) {
  await env.OUTPUTS.put(
    `outputs/${aid}/v1/master.m3u8`,
    '#EXTM3U\n#EXT-X-VERSION:7\n',
    {
      httpMetadata: { contentType: 'application/vnd.apple.mpegurl' },
    },
  );
  const segment = new Uint8Array(1000).map((_, i) => i % 251);
  await env.OUTPUTS.put(`outputs/${aid}/v1/720p/seg_3.m4s`, segment, {
    httpMetadata: { contentType: 'video/iso.segment' },
  });
  await env.OUTPUTS.put(
    `outputs/${aid}/v1/poster.jpg`,
    new Uint8Array([0xff, 0xd8, 0xff]),
    {
      httpMetadata: { contentType: 'image/jpeg' },
    },
  );
  return segment;
}

const errorOf = async (response: Response) =>
  ((await response.json()) as { error: string }).error;

describe('edge verifier', () => {
  describe('play', () => {
    it('serves with a valid token, then the next viewer from the edge cache', async () => {
      const aid = newAsset();
      await seedVideo(aid);
      const first = await call(
        `/play/${aid}/v1/${await playToken(aid, undefined, { sid: 'viewerA' })}/master.m3u8`,
      );
      const second = await call(
        `/play/${aid}/v1/${await playToken(aid, undefined, { sid: 'viewerB' })}/master.m3u8`,
      );

      expect(first.status).toBe(200);
      expect(await first.text()).toBe('#EXTM3U\n#EXT-X-VERSION:7\n');
      expect(first.headers.get('X-Edge-Cache')).toBe('MISS');
      // Another viewer's token: the token is not part of the cache key.
      expect(second.status).toBe(200);
      expect(second.headers.get('X-Edge-Cache')).toBe('HIT');
      expect(await second.text()).toBe('#EXTM3U\n#EXT-X-VERSION:7\n');
      expect(second.headers.get('Content-Type')).toBe(
        'application/vnd.apple.mpegurl',
      );
      expect(second.headers.get('Cache-Control')).toBe('private, max-age=600');
      expect(second.headers.get('X-Content-Type-Options')).toBe('nosniff');
    });

    it('keeps the cached copy free of per-request headers, with a 1-year edge TTL', async () => {
      const aid = newAsset();
      await seedVideo(aid);
      await (
        await call(`/play/${aid}/v1/${await playToken(aid)}/master.m3u8`, {
          headers: { Origin: LMS },
        })
      ).text();

      const cached = await caches.default.match(
        `${HOST}/play/${aid}/v1/master.m3u8`,
      );
      expect(cached).toBeDefined();
      expect(cached!.headers.get('Cache-Control')).toBe(
        'public, max-age=31536000, immutable',
      );
      expect(cached!.headers.get('Access-Control-Allow-Origin')).toBeNull();
      expect(cached!.headers.get('Content-Disposition')).toBeNull();
      await cached!.text();
    });

    it('keeps a long lecture playing past the time a short token would have expired', async () => {
      const aid = newAsset();
      await seedVideo(aid);
      // A 2-hour lecture: duration + 1 h.
      const lectureToken = await playToken(aid, NOW + 3 * HOUR);
      const shortToken = await playToken(aid, NOW + 300);

      const late = await call(
        `/play/${aid}/v1/${lectureToken}/720p/seg_3.m4s`,
        {},
        (NOW + 2 * HOUR + 55 * 60) * 1000,
      );
      const expired = await call(
        `/play/${aid}/v1/${shortToken}/720p/seg_3.m4s`,
        {},
        (NOW + 10 * 60) * 1000,
      );

      expect(late.status).toBe(200);
      expect((await late.arrayBuffer()).byteLength).toBe(1000);
      expect(expired.status).toBe(403);
      expect(await errorOf(expired)).toBe('expired');
    });

    it('accepts a token signed with the previous key (rotation)', async () => {
      const aid = newAsset();
      await seedVideo(aid);
      const token = await sign(
        { aid, scp: 'play', pv: 1, exp: NOW + HOUR },
        PREVIOUS,
      );

      expect((await call(`/play/${aid}/v1/${token}/master.m3u8`)).status).toBe(
        200,
      );
    });

    it.each([
      ['expired', async (aid: string) => playToken(aid, NOW - 120), 'expired'],
      [
        'a token whose expiry was extended',
        async (aid: string) => {
          const [v, claims, sig] = (await playToken(aid)).split('.') as [
            string,
            string,
            string,
          ];
          const decoded = JSON.parse(
            atob(claims.replace(/-/g, '+').replace(/_/g, '/')),
          );
          const longer = btoa(
            JSON.stringify({ ...decoded, exp: decoded.exp + 86_400 }),
          )
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/, '');
          return `${v}.${longer}.${sig}`;
        },
        'bad_signature',
      ],
      [
        'a token with a corrupted claims part',
        async (aid: string) => {
          const [v, claims, sig] = (await playToken(aid)).split('.');
          return `${v}.${claims}x.${sig}`;
        },
        'malformed',
      ],
      [
        'a view token',
        async (aid: string) => sign({ aid, scp: 'view', exp: NOW + HOUR }),
        'wrong_scope',
      ],
      [
        'another asset’s token',
        async () => playToken(newAsset()),
        'wrong_asset',
      ],
      [
        'a token for another version',
        async (aid: string) =>
          sign({ aid, scp: 'play', pv: 2, exp: NOW + HOUR }),
        'wrong_version',
      ],
      [
        'an unknown key',
        async (aid: string) =>
          sign(
            { aid, scp: 'play', pv: 1, exp: NOW + HOUR },
            { kid: 'dk-other', secret: 'x'.repeat(40) },
          ),
        'unknown_key',
      ],
      ['garbage', async () => 'not-a-token', 'malformed'],
    ])(
      'refuses %s with 403, even when the object is cached',
      async (_case, token, reason) => {
        const aid = newAsset();
        await seedVideo(aid);
        await (
          await call(`/play/${aid}/v1/${await playToken(aid)}/master.m3u8`)
        ).text();

        const response = await call(
          `/play/${aid}/v1/${await token(aid)}/master.m3u8`,
        );

        expect(response.status).toBe(403);
        expect(await errorOf(response)).toBe(reason);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
      },
    );
  });

  describe('Range and HEAD', () => {
    it('answers a byte range with 206 from storage', async () => {
      const aid = newAsset();
      const segment = await seedVideo(aid);
      const path = `/play/${aid}/v1/${await playToken(aid)}/720p/seg_3.m4s`;

      const middle = await call(path, { headers: { Range: 'bytes=100-199' } });
      const tail = await call(path, { headers: { Range: 'bytes=-10' } });
      const beyond = await call(path, { headers: { Range: 'bytes=2000-' } });

      expect(middle.status).toBe(206);
      expect(middle.headers.get('Content-Range')).toBe('bytes 100-199/1000');
      expect(middle.headers.get('Content-Length')).toBe('100');
      expect(new Uint8Array(await middle.arrayBuffer())).toEqual(
        segment.slice(100, 200),
      );
      expect(tail.headers.get('Content-Range')).toBe('bytes 990-999/1000');
      expect(new Uint8Array(await tail.arrayBuffer())).toEqual(
        segment.slice(990),
      );
      expect(beyond.status).toBe(416);
      expect(beyond.headers.get('Content-Range')).toBe('bytes */1000');
    });

    it('answers HEAD with the headers only, cached or not', async () => {
      const aid = newAsset();
      await seedVideo(aid);
      const path = `/play/${aid}/v1/${await playToken(aid)}/720p/seg_3.m4s`;

      const cold = await call(path, { method: 'HEAD' });
      await (await call(path)).arrayBuffer();
      const warm = await call(path, { method: 'HEAD' });

      for (const response of [cold, warm]) {
        expect(response.status).toBe(200);
        expect(response.headers.get('Content-Length')).toBe('1000');
        expect(response.headers.get('ETag')).toBeTruthy();
        expect(await response.text()).toBe('');
      }
      expect(warm.headers.get('X-Edge-Cache')).toBe('HIT');
    });

    it('answers a matching If-None-Match with 304', async () => {
      const aid = newAsset();
      await seedVideo(aid);
      const path = `/play/${aid}/v1/${await playToken(aid)}/master.m3u8`;
      const first = await call(path);
      await first.text();

      const again = await call(path, {
        headers: { 'If-None-Match': first.headers.get('ETag')! },
      });

      expect(again.status).toBe(304);
      expect(await again.text()).toBe('');
    });
  });

  describe('CORS', () => {
    it('allows the configured origins, after the cache lookup', async () => {
      const aid = newAsset();
      await seedVideo(aid);
      const path = `/play/${aid}/v1/${await playToken(aid)}/master.m3u8`;

      const allowed = await call(path, { headers: { Origin: LMS } });
      const other = await call(path, {
        headers: { Origin: 'https://evil.example' },
      });

      expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe(LMS);
      expect(allowed.headers.get('Access-Control-Expose-Headers')).toBe(
        'Content-Length, Content-Range',
      );
      expect(allowed.headers.get('Vary')).toBe('Origin');
      expect(
        allowed.headers.get('Access-Control-Allow-Credentials'),
      ).toBeNull();
      expect(other.status).toBe(200); // served, but the browser won't let that page read it
      expect(other.headers.get('X-Edge-Cache')).toBe('HIT');
      expect(other.headers.get('Access-Control-Allow-Origin')).toBeNull();
    });

    it('answers preflights for allowed origins only', async () => {
      const aid = newAsset();
      const path = `/play/${aid}/v1/${await playToken(aid)}/master.m3u8`;
      const preflight = (origin: string) =>
        call(path, {
          method: 'OPTIONS',
          headers: {
            Origin: origin,
            'Access-Control-Request-Method': 'GET',
            'Access-Control-Request-Headers': 'range',
          },
        });

      const allowed = await preflight(LMS);
      const other = await preflight('https://evil.example');

      expect(allowed.status).toBe(204);
      expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe(LMS);
      expect(allowed.headers.get('Access-Control-Allow-Methods')).toBe(
        'GET, HEAD, OPTIONS',
      );
      expect(allowed.headers.get('Access-Control-Allow-Headers')).toBe('Range');
      expect(other.status).toBe(403);
      expect(other.headers.get('Access-Control-Allow-Origin')).toBeNull();
    });

    it('adds CORS to a 403, so the player can read why', async () => {
      const aid = newAsset();
      const response = await call(
        `/play/${aid}/v1/${await playToken(aid, NOW - 600)}/master.m3u8`,
        {
          headers: { Origin: LMS },
        },
      );

      expect(response.status).toBe(403);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(LMS);
    });
  });

  describe('download and view', () => {
    async function seedFile(aid: string, contentType: string) {
      await env.OUTPUTS.put(`outputs/${aid}/file`, 'file-bytes', {
        httpMetadata: { contentType },
      });
    }

    it('serves a download as an attachment under the name in the URL, which is not in the cache key', async () => {
      const aid = newAsset();
      await seedFile(aid, 'application/pdf');
      const token = await sign({ aid, scp: 'download', exp: NOW + HOUR });

      const first = await call(
        `/download/${aid}/${token}/Week%201%20notes.pdf`,
      );
      const second = await call(
        `/download/${aid}/${await sign({ aid, scp: 'download', exp: NOW + HOUR, sid: 's2' })}/${encodeURIComponent('講義ノート.pdf')}`,
      );

      expect(first.status).toBe(200);
      expect(await first.text()).toBe('file-bytes');
      expect(first.headers.get('Content-Disposition')).toBe(
        `attachment; filename="Week 1 notes.pdf"; filename*=UTF-8''Week%201%20notes.pdf`,
      );
      expect(second.headers.get('X-Edge-Cache')).toBe('HIT');
      expect(second.headers.get('Content-Disposition')).toBe(
        `attachment; filename="download.pdf"; filename*=UTF-8''%E8%AC%9B%E7%BE%A9%E3%83%8E%E3%83%BC%E3%83%88.pdf`,
      );
      const cached = await caches.default.match(`${HOST}/download/${aid}`);
      expect(cached!.headers.get('Content-Disposition')).toBeNull();
      await cached!.text();
    });

    it('serves an image and a video poster inline', async () => {
      const image = newAsset();
      await seedFile(image, 'image/png');
      const video = newAsset();
      await seedVideo(video);

      const png = await call(
        `/view/${image}/${await sign({ aid: image, scp: 'view', exp: NOW + 24 * HOUR })}/file`,
      );
      const poster = await call(
        `/view/${video}/${await sign({ aid: video, scp: 'view', exp: NOW + HOUR })}/v1/poster.jpg`,
      );

      expect(png.status).toBe(200);
      expect(png.headers.get('Content-Type')).toBe('image/png');
      expect(png.headers.get('Content-Disposition')).toBe('inline');
      expect(poster.status).toBe(200);
      expect(poster.headers.get('Content-Type')).toBe('image/jpeg');
      await png.text();
      await poster.text();
    });

    it('never shows a document inline through view', async () => {
      const aid = newAsset();
      await seedFile(aid, 'application/pdf');

      const response = await call(
        `/view/${aid}/${await sign({ aid, scp: 'view', exp: NOW + HOUR })}/file`,
      );

      expect(response.status).toBe(403);
      expect(await errorOf(response)).toBe('not_viewable');
    });

    it('refuses a download token for view and a view token for download', async () => {
      const aid = newAsset();
      await seedFile(aid, 'image/png');
      const view = await sign({ aid, scp: 'view', exp: NOW + HOUR });
      const download = await sign({ aid, scp: 'download', exp: NOW + HOUR });

      expect((await call(`/download/${aid}/${view}/a.png`)).status).toBe(403);
      expect((await call(`/view/${aid}/${download}/file`)).status).toBe(403);
    });
  });

  describe('deny list', () => {
    it('refuses a blocked asset, even with a valid token and a cached copy', async () => {
      const aid = newAsset();
      await seedVideo(aid);
      const path = `/play/${aid}/v1/${await playToken(aid)}/master.m3u8`;
      await (await call(path)).text();

      await env.DENY_LIST.put(
        denyListKey(aid),
        JSON.stringify({ reason: 'takedown' }),
      );
      const response = await call(path);

      expect(response.status).toBe(403);
      expect(await errorOf(response)).toBe('blocked');
    });
  });

  describe('everything else', () => {
    it('answers 404 for unknown paths and missing objects, 405 for other methods', async () => {
      const aid = newAsset();
      const token = await playToken(aid);

      expect((await call(`/originals/${aid}/${token}/source`)).status).toBe(
        404,
      );
      expect((await call(`/play/${aid}/v1/${token}/poster.jpg`)).status).toBe(
        404,
      );
      expect((await call(`/play/${aid}/v1/${token}/master.m3u8`)).status).toBe(
        404,
      );
      const post = await call(`/play/${aid}/v1/${token}/master.m3u8`, {
        method: 'POST',
      });
      expect(post.status).toBe(405);
      expect(post.headers.get('Allow')).toBe('GET, HEAD, OPTIONS');
    });

    it('serves objects above the cache limit without caching them', async () => {
      const aid = newAsset();
      await env.OUTPUTS.put(`outputs/${aid}/file`, new Uint8Array(1_500_000), {
        httpMetadata: { contentType: 'application/zip' },
      });
      const path = `/download/${aid}/${await sign({ aid, scp: 'download', exp: NOW + HOUR })}/big.zip`;

      const first = await call(path);
      await first.arrayBuffer();
      const second = await call(path);
      await second.arrayBuffer();

      expect(first.headers.get('X-Edge-Cache')).toBe('MISS');
      expect(second.headers.get('X-Edge-Cache')).toBe('MISS');
    });

    it('fails closed (500) when its keys are misconfigured', async () => {
      const aid = newAsset();
      const response = await call(
        `/play/${aid}/v1/${await playToken(aid)}/master.m3u8`,
        {},
        AT,
        { ...env, DELIVERY_KEYS: 'not json' },
      );

      expect(response.status).toBe(500);
    });
  });
});
