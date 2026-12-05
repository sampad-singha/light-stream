import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { CloudflareKvEdgeDenyList } from './cloudflare-kv-edge-deny-list.js';

interface Received {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

let server: Server;
let base: string;
let received: Received[];
let answer: { status: number; body: unknown };

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      received.push({
        method: req.method!,
        url: req.url!,
        headers: req.headers,
        body,
      });
      res
        .writeHead(answer.status, { 'content-type': 'application/json' })
        .end(JSON.stringify(answer.body));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/client/v4`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  received = [];
  answer = { status: 200, body: { success: true, errors: [] } };
});

function adapter() {
  const values: Partial<Env> = {
    CLOUDFLARE_API_BASE_URL: base,
    CLOUDFLARE_ACCOUNT_ID: 'acct-1',
    CLOUDFLARE_KV_NAMESPACE_ID: 'ns-1',
    CLOUDFLARE_KV_API_TOKEN: 'kv-token',
  };
  return new CloudflareKvEdgeDenyList({
    get: (key: keyof Env) => values[key],
  } as unknown as ConfigService<Env, true>);
}

const block = {
  assetId: 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW',
  ttlMs: 24 * 3_600_000,
  reason: 'takedown request',
  blockedBy: 'admin-app',
  at: new Date('2026-12-05T12:00:00.000Z'),
};

describe('CloudflareKvEdgeDenyList', () => {
  it('PUTs asset:{id} to the namespace with the TTL, the token and the entry', async () => {
    await adapter().block(block);

    const [request] = received;
    expect(request!.method).toBe('PUT');
    expect(request!.url).toBe(
      '/client/v4/accounts/acct-1/storage/kv/namespaces/ns-1/values/asset%3Aast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW?expiration_ttl=86400',
    );
    expect(request!.headers.authorization).toBe('Bearer kv-token');
    expect(request!.headers['content-type']).toMatch(/^multipart\/form-data/);
    expect(request!.body).toContain(
      JSON.stringify({
        blockedAt: '2026-12-05T12:00:00.000Z',
        blockedBy: 'admin-app',
        reason: 'takedown request',
      }),
    );
  });

  it('never asks for less than KV’s 60 s minimum', async () => {
    await adapter().block({ ...block, ttlMs: 5_000 });

    expect(received[0]!.url).toMatch(/expiration_ttl=60$/);
  });

  it.each([
    [
      500,
      { success: false, errors: [{ message: 'internal' }] },
      /HTTP 500 \(internal\)/,
    ],
    [
      200,
      { success: false, errors: [{ message: 'namespace not found' }] },
      /namespace not found/,
    ],
    [403, 'not json', /HTTP 403/],
  ])('fails on HTTP %i', async (status, body, message) => {
    answer = { status, body };

    await expect(adapter().block(block)).rejects.toThrow(message);
  });
});
