/**
 * The shared edge rules under Node (the Node edge stub's runtime); the Worker's own suite runs
 * the same code in workerd (edge/cloudflare-worker/test). Tokens are signed by Streaming's
 * signer, so this also ties the edge to the service.
 */
import { readFileSync } from 'node:fs';
import { signDeliveryToken } from '../../../src/lib/delivery/delivery-token.js';
import { readEdgeConfig } from '../src/config.js';
import {
  handleDelivery,
  type DeliveryServices,
  type StoredObject,
} from '../src/handler.js';
import { parseRoute } from '../src/routes.js';
import { importKeys, verifyToken, type DeliveryRequest } from '../src/token.js';

const VECTORS = JSON.parse(
  readFileSync('docs/delivery-token-vectors.json', 'utf8'),
) as {
  keys: {
    signers: { current: { kid: string; secret: string } };
    verifier: Record<string, string>;
  };
  clockSkewSeconds: number;
  maxLifetimeSeconds: number;
  verification: {
    name: string;
    token: string;
    now: number;
    request: unknown;
    expected: unknown;
  }[];
  routes: { path: string; expected: Record<string, unknown> | null }[];
};

describe('delivery token v1 under Node: the shared vectors', () => {
  it.each(VECTORS.verification.map((v) => [v.name, v] as const))(
    'verifies "%s" as the vector says',
    async (_name, vector) => {
      const result = await verifyToken(
        vector.token,
        vector.request as DeliveryRequest,
        {
          keys: await importKeys(VECTORS.keys.verifier),
          nowSeconds: vector.now,
          clockSkewSeconds: VECTORS.clockSkewSeconds,
          maxLifetimeSeconds: VECTORS.maxLifetimeSeconds,
        },
      );
      expect(result).toEqual(vector.expected);
    },
  );

  it.each(VECTORS.routes.map((r) => [r.path, r] as const))(
    'maps %s as the vector says',
    (_path, vector) => {
      const route = parseRoute(vector.path);
      if (vector.expected === null) expect(route).toBeNull();
      else expect(route).toMatchObject(vector.expected);
    },
  );
});

describe('handleDelivery with an in-memory bucket', () => {
  const NOW = 1_796_472_000;
  const ASSET = 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW';
  const { kid, secret } = VECTORS.keys.signers.current;
  const config = readEdgeConfig({
    DELIVERY_KEYS: JSON.stringify(VECTORS.keys.verifier),
    ALLOWED_ORIGINS: 'https://lms.example.test',
  });
  const segment = new Uint8Array(1000).map((_, i) => i % 251);
  const objects = new Map<
    string,
    { meta: StoredObject; bytes: Uint8Array<ArrayBuffer> }
  >([
    [
      `outputs/${ASSET}/v1/720p/seg_3.m4s`,
      {
        meta: {
          size: segment.length,
          contentType: 'video/iso.segment',
          etag: '"abc"',
          uploaded: new Date(0),
        },
        bytes: segment,
      },
    ],
  ]);
  const blocked = new Set<string>();
  const services: DeliveryServices = {
    storage: {
      head: (key) => Promise.resolve(objects.get(key)?.meta ?? null),
      get: (key, range) => {
        const object = objects.get(key);
        if (!object) return Promise.resolve(null);
        const bytes = range
          ? object.bytes.slice(range.offset, range.offset + range.length)
          : object.bytes;
        return Promise.resolve({
          ...object.meta,
          body: new Blob([bytes]).stream(),
        });
      },
    },
    blocklist: {
      isBlocked: (assetId) => Promise.resolve(blocked.has(assetId)),
    },
    waitUntil: () => undefined,
    logError: () => undefined,
  };
  const token = (exp = NOW + 3600) =>
    signDeliveryToken({ aid: ASSET, scp: 'play', pv: 1, exp, kid }, secret);
  const get = (path: string, headers: Record<string, string> = {}) =>
    handleDelivery(
      new Request(`https://media.example.test${path}`, { headers }),
      config,
      services,
      NOW * 1000,
    );

  it('serves a segment for a valid token, with the per-request headers', async () => {
    const response = await get(`/play/${ASSET}/v1/${token()}/720p/seg_3.m4s`, {
      Origin: 'https://lms.example.test',
    });

    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(segment);
    expect(response.headers.get('cache-control')).toBe('private, max-age=600');
    expect(response.headers.get('x-edge-cache')).toBe('MISS');
    expect(response.headers.get('access-control-allow-origin')).toBe(
      'https://lms.example.test',
    );
  });

  it('answers a byte range with 206', async () => {
    const response = await get(`/play/${ASSET}/v1/${token()}/720p/seg_3.m4s`, {
      Range: 'bytes=10-19',
    });

    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 10-19/1000');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      segment.slice(10, 20),
    );
  });

  it('refuses an expired token (after the clock skew) and a blocked asset with 403', async () => {
    const expired = await get(
      `/play/${ASSET}/v1/${token(NOW - 61)}/720p/seg_3.m4s`,
    );
    expect(expired.status).toBe(403);
    expect(await expired.json()).toEqual({ error: 'expired' });

    blocked.add(ASSET);
    const refused = await get(`/play/${ASSET}/v1/${token()}/720p/seg_3.m4s`);
    blocked.delete(ASSET);
    expect(await refused.json()).toEqual({ error: 'blocked' });
  });

  it('answers 404 for a path that maps to no object and for unknown paths', async () => {
    expect(
      (await get(`/play/${ASSET}/v1/${token()}/720p/seg_4.m4s`)).status,
    ).toBe(404);
    expect((await get(`/originals/${ASSET}/${token()}/source`)).status).toBe(
      404,
    );
  });
});
