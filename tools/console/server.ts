/**
 * The test console (docs/console.md): a page on http://localhost:4200 and a stand-in for Main
 * behind it, for checking the service by hand before Main and the LMS front end exist.
 *
 *   npm run console                       reads .env.staging (the staging keys)
 *   npm run console -- --file .env        the dev setup (keys from .keys/service-auth)
 *
 * Like Main, it signs service tokens with Main's private key and calls Streaming's internal
 * API; the browser only ever talks to it (never holds a token) and uploads straight to storage
 * through presigned URLs, as the real LMS will. It receives and verifies Streaming's webhooks
 * (WEBHOOK_URL=http://localhost:4200/webhooks/streaming). With DELIVERY_BASE_URL on localhost
 * it also runs the Node edge stub (edge/node-stub: the Worker's rules, reading the outputs
 * bucket) on that port, for playback without a domain.
 *
 * It listens on loopback only and answers only pages served by itself. It prints no secret.
 * A test tool: never deployed.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { join, resolve } from 'node:path';
import { startEdgeStub } from '../../edge/node-stub/edge-stub.js';
import { serviceClaims, signToken } from '../../scripts/service-auth/jwt.js';
import {
  assertGitIgnored,
  envFilePath,
  readStagingEnv,
} from '../../scripts/staging/env-file.js';
import {
  verifyWebhookSignature,
  WEBHOOK_HEADERS,
} from '../../src/lib/webhooks/webhook-signature.js';

// ── Configuration (from the env file; nothing printed but names) ────────────
const args = process.argv.slice(2);
const option = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};
const file = envFilePath(
  args.includes('--file') ? args : ['--file', '.env.staging'],
);
assertGitIgnored(file);
const env = readStagingEnv(file).values;
const PORT = Number(option('port', '4200'));
const ORIGIN = `http://localhost:${PORT}`;
const API = `http://127.0.0.1:${env.API_PORT ?? 3000}`;
const WORKER_HEALTH = `http://127.0.0.1:${env.WORKER_HEALTH_PORT ?? 3001}/health/ready`;
const WEBHOOK_PATH = '/webhooks/streaming';

const kid = env.SERVICE_AUTH_CURRENT_KID;
if (!kid) throw new Error(`SERVICE_AUTH_CURRENT_KID is not set in ${file}`);
const keyPath = [
  join('.keys', 'staging', 'service-auth', `${kid}.private.pem`),
  join('.keys', 'service-auth', `${kid}.private.pem`),
].find((p) => existsSync(p));
if (!keyPath) {
  throw new Error(
    `No private key for "${kid}" in .keys/staging/service-auth or .keys/service-auth (npm run staging:secrets -- --only service-auth)`,
  );
}
const privateKey = readFileSync(keyPath, 'utf8');
const webhookSecrets: Record<string, string> =
  env.WEBHOOK_SIGNING_KEY_ID && env.WEBHOOK_SIGNING_SECRET
    ? { [env.WEBHOOK_SIGNING_KEY_ID]: env.WEBHOOK_SIGNING_SECRET }
    : {};

// ── Main's half: service tokens and calls to Streaming ──────────────────────
const tokens = new Map<string, { token: string; until: number }>();
function token(admin: boolean): string {
  const scope = admin
    ? 'streaming:internal streaming:admin'
    : 'streaming:internal';
  const cached = tokens.get(scope);
  if (cached && cached.until > Date.now()) return cached.token;
  const fresh = signToken({
    key: privateKey,
    kid: kid!,
    claims: serviceClaims({
      scope,
      issuer: env.SERVICE_AUTH_ISSUER,
      audience: env.SERVICE_AUTH_AUDIENCE,
      subject: env.SERVICE_AUTH_SUBJECT,
    }),
  });
  tokens.set(scope, { token: fresh, until: Date.now() + 4 * 60_000 });
  return fresh;
}

interface Answer {
  status: number;
  body: unknown;
}

async function streaming(
  method: string,
  path: string,
  options: {
    body?: unknown;
    admin?: boolean;
    headers?: Record<string, string>;
  } = {},
): Promise<Answer> {
  try {
    const response = await fetch(`${API}/internal/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token(options.admin ?? false)}`,
        ...(options.body === undefined
          ? {}
          : { 'content-type': 'application/json' }),
        ...options.headers,
      },
      ...(options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text ? (JSON.parse(text) as unknown) : null,
    };
  } catch (error) {
    return {
      status: 502,
      body: {
        errorCode: 'STREAMING_UNREACHABLE',
        message: `The api at ${API} does not answer (${error instanceof Error ? error.message : 'error'}). Is it running?`,
      },
    };
  }
}

// ── Webhooks from Streaming ─────────────────────────────────────────────────
interface Received {
  at: string;
  eventId: string;
  eventType: string;
  assetId: string;
  verified: boolean;
  reason?: string;
  data: unknown;
}
const received: Received[] = [];

function receiveWebhook(
  req: IncomingMessage,
  rawBody: string,
  res: ServerResponse,
) {
  const header = (name: string) => {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const verified = verifyWebhookSignature({
    secrets: webhookSecrets,
    keyId: header(WEBHOOK_HEADERS.keyId),
    timestamp: header(WEBHOOK_HEADERS.timestamp),
    signature: header(WEBHOOK_HEADERS.signature),
    rawBody,
    nowSeconds: Math.floor(Date.now() / 1000),
  });
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    // recorded as unverified below
  }
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  received.unshift({
    at: new Date().toISOString(),
    eventId: text(body.eventId) || text(header(WEBHOOK_HEADERS.eventId)),
    eventType: text(body.eventType),
    assetId: text(body.assetId),
    verified: verified.ok,
    ...(verified.ok ? {} : { reason: verified.reason }),
    data: body.data ?? null,
  });
  received.length = Math.min(received.length, 300);
  // As Main must: 401 for a request that doesn't verify, 2xx once it is handled.
  res.writeHead(verified.ok ? 204 : 401).end();
}

// ── The edge without a domain: the Node edge stub on DELIVERY_BASE_URL ─────
let edge = 'none';
const delivery = env.DELIVERY_BASE_URL
  ? new URL(env.DELIVERY_BASE_URL)
  : undefined;
if (delivery && ['localhost', '127.0.0.1'].includes(delivery.hostname)) {
  if (!env.DELIVERY_SIGNING_KEY_ID || !env.DELIVERY_SIGNING_SECRET) {
    throw new Error(
      'DELIVERY_SIGNING_KEY_ID and _SECRET are needed for the local edge',
    );
  }
  await startEdgeStub({
    host: '127.0.0.1',
    port: Number(delivery.port || 80),
    vars: {
      DELIVERY_KEYS: JSON.stringify({
        [env.DELIVERY_SIGNING_KEY_ID]: env.DELIVERY_SIGNING_SECRET,
      }),
      ALLOWED_ORIGINS: ORIGIN,
    },
    storage: {
      endpoint: env.STORAGE_ENDPOINT,
      region: env.STORAGE_REGION ?? 'auto',
      accessKeyId: env.STORAGE_ACCESS_KEY_ID ?? '',
      secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY ?? '',
      forcePathStyle: env.STORAGE_FORCE_PATH_STYLE === 'true',
      bucket: env.STORAGE_OUTPUTS_BUCKET ?? '',
    },
  });
  edge = `local edge stub on ${delivery.host} (reads ${env.STORAGE_OUTPUTS_BUCKET})`;
} else if (delivery) {
  edge = `Worker on ${delivery.host}`;
}

// ── The page's API ──────────────────────────────────────────────────────────
const ASSET = /^\/console\/assets\/(ast_[0-9A-Z]{26})(?:\/([a-z]+))?$/;
const UPLOAD = /^\/console\/uploads\/(upl_[0-9A-Z]{26})\/(parts|complete)$/;

async function consoleApi(
  method: string,
  path: string,
  body: Record<string, unknown>,
): Promise<Answer> {
  if (method === 'GET' && path === '/console/status') return status();
  if (method === 'GET' && path === '/console/webhooks') {
    return { status: 200, body: received };
  }
  if (method === 'GET' && path === '/console/assets') {
    return streaming('GET', '/admin/assets?limit=30', { admin: true });
  }
  if (method === 'POST' && path === '/console/uploads') {
    return streaming('POST', '/uploads', {
      body,
      headers: { 'idempotency-key': randomUUID() },
    });
  }
  const upload = UPLOAD.exec(path);
  if (upload && method === 'POST') {
    const [, id, action] = upload;
    return streaming(
      'POST',
      `/uploads/${id}/${action}`,
      action === 'parts' ? { body: { partNumbers: body.partNumbers } } : {},
    );
  }
  const asset = ASSET.exec(path);
  if (asset) {
    const [, id, action] = asset;
    const sessions: Record<string, string> = {
      playback: '/playback-sessions',
      view: '/view-sessions',
      download: '/download-sessions',
    };
    if (method === 'GET' && !action) {
      const [view, history] = await Promise.all([
        streaming('GET', `/assets/${id}`),
        streaming('GET', `/admin/assets/${id}/history?limit=5`, {
          admin: true,
        }),
      ]);
      return {
        status: view.status,
        body: {
          asset: view.body,
          history: history.status === 200 ? history.body : null,
        },
      };
    }
    if (method === 'POST' && action && sessions[action]) {
      return streaming('POST', sessions[action], {
        body: { assetId: id, sessionId: 'console' },
      });
    }
    if (method === 'POST' && (action === 'attach' || action === 'detach')) {
      return streaming('POST', `/assets/${id}/${action}`, {
        body: { refType: 'console', refId: 'manual-check' },
      });
    }
    if (method === 'POST' && action === 'retry') {
      return streaming('POST', `/assets/${id}/retry`, { admin: true });
    }
    if (method === 'DELETE' && !action) {
      return streaming('DELETE', `/assets/${id}?force=true`, { admin: true });
    }
  }
  return {
    status: 404,
    body: { errorCode: 'NOT_FOUND', message: `${method} ${path}` },
  };
}

async function status(): Promise<Answer> {
  const probe = async (url: string) => {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
      return r.ok ? 'ready' : `not ready (${r.status})`;
    } catch {
      return 'not running';
    }
  };
  const webhookUrl = env.WEBHOOK_URL;
  const expected = `${ORIGIN}${WEBHOOK_PATH}`;
  return {
    status: 200,
    body: {
      envFile: file,
      api: await probe(`${API}/health/ready`),
      worker: await probe(WORKER_HEALTH),
      edge,
      webhooks: !webhookUrl
        ? 'WEBHOOK_URL is not set: Streaming sends none'
        : webhookUrl === expected ||
            webhookUrl === expected.replace('localhost', '127.0.0.1')
          ? `received here (${received.length})`
          : `WEBHOOK_URL points elsewhere (${new URL(webhookUrl).host}); set ${expected}`,
      verifying: Object.keys(webhookSecrets).length > 0,
    },
  };
}

// ── HTTP ─────────────────────────────────────────────────────────────────────
const page = resolve('tools/console/index.html');
const hls = resolve('node_modules/hls.js/dist/hls.min.js');

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', ORIGIN);
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const rawBody = Buffer.concat(chunks).toString('utf8');

  if (req.method === 'POST' && url.pathname === WEBHOOK_PATH) {
    receiveWebhook(req, rawBody, res);
    return;
  }
  // Only this page may use the console: no other site (or rebound DNS name) can reach it.
  const host = req.headers.host ?? '';
  if (
    ![`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`].includes(host)
  ) {
    res.writeHead(421).end('Misdirected request');
    return;
  }
  if (req.headers.origin && req.headers.origin !== ORIGIN) {
    res.writeHead(403).end('Forbidden origin');
    return;
  }
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(readFileSync(page));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/hls.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' });
    res.end(readFileSync(hls));
    return;
  }
  if (url.pathname.startsWith('/console/')) {
    let body: Record<string, unknown> = {};
    try {
      body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    } catch {
      res.writeHead(400).end('Bad JSON');
      return;
    }
    const answer = await consoleApi(req.method ?? 'GET', url.pathname, body);
    res.writeHead(answer.status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify(answer.body));
    return;
  }
  res.writeHead(404).end('Not found');
}

const server = (address: string) =>
  createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      console.error(
        'Console error:',
        error instanceof Error ? error.message : error,
      );
      if (!res.headersSent) res.writeHead(500).end();
    });
  }).listen(PORT, address);

server('127.0.0.1');
// Browsers may try ::1 first for "localhost"; not every machine has IPv6 loopback.
server('::1').on('error', () => undefined);

console.log(
  `Test console on ${ORIGIN}   (config: ${file}, Main's key: ${kid})`,
);
console.log(`  Streaming api: ${API}   worker health: ${WORKER_HEALTH}`);
console.log(`  Webhooks: set WEBHOOK_URL=${ORIGIN}${WEBHOOK_PATH} in ${file}`);
console.log(`  Edge: ${edge}`);
