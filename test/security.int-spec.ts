/**
 * Security checks that run on every PR (ADR 027 §5): every route the api serves needs a
 * service token (health probes excepted) and is part of the OpenAPI contract; presigned
 * upload URLs are short-lived and scoped to one upload. Response scanning for storage keys
 * and credentials is in test/e2e/security.e2e-spec.ts (real processed assets).
 */
import type { INestApplication } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { StoragePort } from '../src/common/storage/storage.port.js';
import { bearer, createApiApp, serviceToken } from './support/api-app.js';
import { deleteOriginals } from './support/originals.js';

interface Route {
  method: string;
  /** Express form: `/internal/v1/assets/:assetId`. */
  path: string;
}

/** Every route registered on the api's Express app (not the OpenAPI document). */
function registeredRoutes(app: INestApplication<App>): Route[] {
  const express = app.getHttpAdapter().getInstance() as {
    router: {
      stack: {
        route?: { path: string; methods: Record<string, boolean> };
      }[];
    };
  };
  // Nest registers each endpoint for exactly one method; its middleware mounts (`all`) list
  // every HTTP verb and are not endpoints.
  return express.router.stack.flatMap((layer) => {
    const methods = Object.keys(layer.route?.methods ?? {});
    return methods.length === 1
      ? [{ method: methods[0]!, path: layer.route!.path }]
      : [];
  });
}

const SAMPLE_PARAMS: Record<string, string> = {
  assetId: 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW',
  uploadId: 'upl_01JDQ8Z5K3M4N5P6Q7R8S9T0VW',
  job: 'expire-sessions',
};
const concrete = (path: string) =>
  path.replace(/:(\w+)/g, (_, name: string) => {
    const value = SAMPLE_PARAMS[name];
    if (!value) throw new Error(`No sample value for :${name} in ${path}`);
    return value;
  });
const isHealth = (route: Route) => route.path.startsWith('/health/');

describe('every route needs a service token (ADR 027 §5)', () => {
  let app: INestApplication<App>;
  let routes: Route[];

  beforeAll(async () => {
    app = await createApiApp();
    routes = registeredRoutes(app);
  });
  afterAll(() => app.close());

  const send = (route: Route, authorization?: string) => {
    const test = request(app.getHttpServer())
      [route.method as 'get' | 'post' | 'delete'](concrete(route.path))
      .set('Idempotency-Key', 'security-check');
    if (authorization) test.set('Authorization', authorization);
    return route.method === 'get' || route.method === 'delete'
      ? test
      : test.send({});
  };

  it('finds the routes (a sanity check of the enumeration itself)', () => {
    expect(routes.length).toBeGreaterThan(20);
    expect(routes).toContainEqual({
      method: 'post',
      path: '/internal/v1/uploads',
    });
    expect(
      routes
        .filter(isHealth)
        .map((r) => r.path)
        .sort(),
    ).toEqual(['/health/live', '/health/ready']);
  });

  it('serves exactly the operations in docs/openapi.json, health aside', () => {
    const openapi = JSON.parse(readFileSync('docs/openapi.json', 'utf8')) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const documented = Object.entries(openapi.paths)
      .flatMap(([path, operations]) =>
        Object.keys(operations).map((method) => `${method} ${path}`),
      )
      .sort();
    const served = routes
      .filter((r) => !isHealth(r))
      .map((r) => `${r.method} ${r.path.replace(/:(\w+)/g, '{$1}')}`)
      .sort();
    expect(served).toEqual(documented);
  });

  it('answers 401 to every non-health route without a token, or with a bad one', async () => {
    const failures: string[] = [];
    for (const route of routes.filter((r) => !isHealth(r))) {
      for (const authorization of [
        undefined,
        'Bearer not-a-token',
        `Basic ${Buffer.from('main:secret').toString('base64')}`,
        bearer(serviceToken({ lifetimeSeconds: -60 })),
      ]) {
        const res = await send(route, authorization);
        if (res.status !== 401) {
          failures.push(
            `${route.method.toUpperCase()} ${route.path} (${authorization?.slice(0, 12) ?? 'no token'}): ${res.status}`,
          );
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('answers 403 to a valid token without the streaming:internal scope', async () => {
    const failures: string[] = [];
    for (const route of routes.filter((r) => !isHealth(r))) {
      const res = await send(
        route,
        bearer(serviceToken({ scope: 'other:read' })),
      );
      if (res.status !== 403 || res.body.errorCode !== 'INSUFFICIENT_SCOPE') {
        failures.push(
          `${route.method.toUpperCase()} ${route.path}: ${res.status}`,
        );
      }
    }
    expect(failures).toEqual([]);
  });

  it('answers 403 to every admin route without streaming:admin', async () => {
    const admin = routes.filter((r) => r.path.includes('/admin/'));
    expect(admin.length).toBeGreaterThan(5);
    for (const route of admin) {
      const res = await send(route, bearer());
      expect([route.path, res.status, res.body.errorCode]).toEqual([
        route.path,
        403,
        'INSUFFICIENT_SCOPE',
      ]);
    }
  });

  it('serves the health probes without a token', async () => {
    for (const route of routes.filter(isHealth)) {
      const res = await send(route);
      expect([200, 503]).toContain(res.status);
    }
  });
});

describe('presigned upload URLs are short-lived and scoped to one upload', () => {
  let app: INestApplication<App>;
  const ttl = Number(process.env.UPLOAD_URL_TTL_SECONDS ?? 3600);

  /** Assets whose originals and multipart uploads are removed afterwards (no orphans). */
  const created: string[] = [];

  beforeAll(async () => {
    app = await createApiApp();
  });
  afterAll(async () => {
    for (const assetId of created) {
      await deleteOriginals(app.get(StoragePort), assetId);
    }
    await app.close();
  });

  const create = async (sizeBytes: number, key: string) => {
    const response = await request(app.getHttpServer())
      .post('/internal/v1/uploads')
      .set('Authorization', bearer())
      .set('Idempotency-Key', key)
      .send({
        assetType: 'document',
        fileName: 'scoped.pdf',
        contentType: 'application/pdf',
        sizeBytes,
      })
      .expect(201);
    created.push(response.body.assetId as string);
    return response;
  };

  it('a single PUT: one object, PUT only, the declared size and type, within the TTL', async () => {
    const body = Buffer.from('%PDF-1.7\n% scoped upload\n%%EOF\n');
    const { body: created } = await create(body.length, `scoped-${Date.now()}`);
    const url = new URL(created.upload.url as string);

    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(
      ttl,
    );
    expect(
      Date.parse(created.upload.expiresAt as string) - Date.now(),
    ).toBeLessThanOrEqual(ttl * 1000);
    expect(url.pathname).toBe(
      `/${process.env.STORAGE_ORIGINALS_BUCKET}/originals/document/${created.assetId}/source`,
    );
    expect(url.searchParams.get('X-Amz-SignedHeaders')!.split(';')).toEqual(
      expect.arrayContaining(['content-length', 'content-type', 'host']),
    );
    // Only a SigV4 presigned query: no session token, no other parameter.
    expect([...url.searchParams.keys()].sort()).toEqual([
      'X-Amz-Algorithm',
      'X-Amz-Content-Sha256',
      'X-Amz-Credential',
      'X-Amz-Date',
      'X-Amz-Expires',
      'X-Amz-Signature',
      'X-Amz-SignedHeaders',
      'x-id',
    ]);
    // The access key id is in X-Amz-Credential by design; the secret is nowhere (MinIO's
    // dev secret equals its key id, so the key id is taken out first).
    const keyId = encodeURIComponent(process.env.STORAGE_ACCESS_KEY_ID!);
    expect(JSON.stringify(created).replaceAll(keyId, '')).not.toContain(
      process.env.STORAGE_SECRET_ACCESS_KEY,
    );

    const put = (target: URL, data: Buffer, method = 'PUT') =>
      fetch(target, {
        method,
        headers: created.upload.headers as Record<string, string>,
        ...(method === 'PUT' ? { body: new Uint8Array(data) } : {}),
      });
    // Another key, another size or another method: refused by storage.
    const otherKey = new URL(url);
    otherKey.pathname = otherKey.pathname.replace('/source', '/other');
    expect((await put(otherKey, body)).status).toBe(403);
    expect((await put(url, Buffer.concat([body, body]))).status).toBe(403);
    expect((await put(url, body, 'GET')).status).toBe(403);
    // The URL as given works.
    expect((await put(url, body)).status).toBe(200);
  });

  it('multipart: each part URL names this upload and one part, within the TTL', async () => {
    // Above the int env's 5 MiB multipart threshold (vitest.config.int.ts).
    const size = 11 * 1024 * 1024;
    const { body: created } = await create(size, `scoped-mp-${Date.now()}`);
    expect(created.upload.mode).toBe('multipart');
    const { body: signed } = await request(app.getHttpServer())
      .post(`/internal/v1/uploads/${created.uploadId}/parts`)
      .set('Authorization', bearer())
      .send({ partNumbers: [1, 2] })
      .expect(200);

    for (const [i, part] of (signed.parts as { url: string }[]).entries()) {
      const url = new URL(part.url);
      expect(url.pathname).toBe(
        `/${process.env.STORAGE_ORIGINALS_BUCKET}/originals/document/${created.assetId}/source`,
      );
      expect(url.searchParams.get('partNumber')).toBe(String(i + 1));
      expect(url.searchParams.get('uploadId')).toBeTruthy();
      expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(
        ttl,
      );
    }
  });
});
