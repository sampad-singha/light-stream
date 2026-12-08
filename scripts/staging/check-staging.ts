/**
 * Checks the staging Cloudflare setup against .env.staging (docs/cloudflare-staging-setup.md):
 *
 *   npm run check:staging
 *   npm run check:staging -- --file <file> --event-timeout 180
 *
 * With the service's own adapters (S3 storage, the Cloudflare queue source, the KV deny list):
 * storage put/head/delete in both buckets, CORS (rules and a real preflight), lifecycle rules,
 * presigned single and multipart uploads, an upload under originals/ arriving as an event on
 * the queue (pulled and acknowledged), the queue's consumer and DLQ settings, a KV write and
 * read, and the Worker on its domain (a real token, a forged one, the edge cache, CORS).
 *
 * It never prints a secret: only variable names, bucket names and the media host, and every
 * line goes through the service's log redactor. Test objects go under `check-staging/` (no
 * event rule matches) except the one event probe under originals/; all are deleted.
 *
 * Run it BEFORE the staging worker consumes the queue (or with OBJECT_EVENTS_CONSUMER_ENABLED
 * =false): pulling leases every waiting message for 30 s and counts an attempt on it.
 */
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  GetBucketCorsCommand,
  GetBucketLifecycleConfigurationCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { ConfigService } from '@nestjs/config';
import { ulid } from 'ulid';
import { SystemClock } from '../../src/common/clock/system-clock.js';
import {
  createRedactor,
  secretValuesFromEnv,
} from '../../src/common/logging/redact.js';
import { envSchema, envShape, type Env } from '../../src/config/env.schema.js';
import { signDeliveryToken } from '../../src/lib/delivery/delivery-token.js';
import { CloudflareKvEdgeDenyList } from '../../src/lib/edge/cloudflare-kv-edge-deny-list.js';
import { CloudflareDeadLetterQueue } from '../../src/lib/object-events/cloudflare-dead-letter-queue.js';
import { CloudflareQueueObjectEventSource } from '../../src/lib/object-events/cloudflare-queue-object-event-source.js';
import { S3StorageService } from '../../src/lib/storage/s3-storage.service.js';
import { ObjectKeys } from '../../src/module/asset/domain/object-keys.js';
import { assertGitIgnored, envFilePath, readStagingEnv } from './env-file.js';

// ── Setup ───────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const option = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const file = envFilePath(args);
const eventTimeoutMs = Number(option('event-timeout') ?? 120) * 1000;
const allowAnyBucket = args.includes('--allow-any-bucket');

assertGitIgnored(file);
const { values: raw, empty } = readStagingEnv(file);
const redactor = createRedactor([
  ...secretValuesFromEnv(raw),
  ...[
    'DATABASE_URL',
    'REDIS_URL',
    'STORAGE_ACCESS_KEY_ID',
    'CLOUDFLARE_ACCOUNT_ID',
  ]
    .map((k) => raw[k])
    .filter((v): v is string => !!v),
]);
const safe = (text: string) => redactor.text(text);
const message = (error: unknown) =>
  safe(error instanceof Error ? error.message : String(error));

/** One variable, parsed and defaulted by the service's own schema. */
const shape = envShape.shape as Record<
  string,
  {
    safeParse(v: unknown): {
      success: boolean;
      data?: unknown;
      error?: { issues: { message: string }[] };
    };
  }
>;
const overrides: Partial<Record<keyof Env, unknown>> = {
  // A short lease for what this check pulls (others come back sooner).
  OBJECT_EVENTS_VISIBILITY_TIMEOUT_SECONDS: 30,
};
function setting<K extends keyof Env>(key: K): Env[K] {
  if (key in overrides) return overrides[key] as Env[K];
  const result = shape[key]!.safeParse(raw[key]);
  if (!result.success) {
    throw new Error(`${key}: ${result.error!.issues[0]?.message ?? 'invalid'}`);
  }
  return result.data as Env[K];
}
const config = {
  get: (key: keyof Env) => setting(key),
} as unknown as ConfigService<Env, true>;
const required = (key: string): string => {
  const value = raw[key];
  if (!value) throw new Error(`${key} is not set in ${file}`);
  return value;
};

// ── Results ─────────────────────────────────────────────────────────────────
type Status = 'pass' | 'fail' | 'warn' | 'skip';
const results: { status: Status; name: string; detail: string }[] = [];
const ICON: Record<Status, string> = {
  pass: '✓',
  fail: '✗',
  warn: '!',
  skip: '-',
};
function report(status: Status, name: string, detail = '') {
  results.push({ status, name, detail: safe(detail) });
  console.log(`${ICON[status]} ${name}${detail ? `: ${safe(detail)}` : ''}`);
}
class Warning extends Error {}
class Skip extends Error {}
async function check(
  name: string,
  run: () => Promise<string | void> | string | void,
) {
  const started = Date.now();
  try {
    const detail = (await run()) ?? '';
    report(
      'pass',
      name,
      `${detail}${detail ? ' ' : ''}(${Date.now() - started} ms)`,
    );
  } catch (error) {
    if (error instanceof Warning) report('warn', name, error.message);
    else if (error instanceof Skip) report('skip', name, error.message);
    else report('fail', name, message(error));
  }
}
const timeout = (ms = 15_000) => AbortSignal.timeout(ms);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const run = Date.now().toString(36);
let storage: S3StorageService | undefined;
const probeKey = (name: string) => `check-staging/${run}/${name}`;

console.log(`Checking the staging setup from ${file} (run ${run})\n`);

// ── 1. Local: the Worker's config matches .env.staging ──────────────────────
await check('wrangler.jsonc staging section', () => {
  if (raw.DELIVERY_BASE_URL && isLocal(raw.DELIVERY_BASE_URL)) {
    throw new Skip('DELIVERY_BASE_URL is local: no Worker to deploy');
  }
  const text = readFileSync('edge/cloudflare-worker/wrangler.jsonc', 'utf8');
  const staging = (parseJsonc(text) as { env?: Record<string, WranglerEnv> })
    .env?.staging;
  if (!staging) throw new Error('no env.staging section');
  const problems: string[] = [];
  if (JSON.stringify(staging).includes('REPLACE_'))
    problems.push('REPLACE_* placeholders left');
  const host = raw.DELIVERY_BASE_URL
    ? new URL(raw.DELIVERY_BASE_URL).host
    : undefined;
  const route = staging.routes?.[0];
  if (!route?.custom_domain) problems.push('the route is not a custom domain');
  if (host && route?.pattern !== host)
    problems.push(`route ${route?.pattern} ≠ DELIVERY_BASE_URL host ${host}`);
  const bucket = staging.r2_buckets?.find(
    (b) => b.binding === 'OUTPUTS',
  )?.bucket_name;
  if (raw.STORAGE_OUTPUTS_BUCKET && bucket !== raw.STORAGE_OUTPUTS_BUCKET) {
    problems.push(
      `OUTPUTS bucket ${bucket} ≠ STORAGE_OUTPUTS_BUCKET ${raw.STORAGE_OUTPUTS_BUCKET}`,
    );
  }
  const kv = staging.kv_namespaces?.find((n) => n.binding === 'DENY_LIST')?.id;
  if (raw.CLOUDFLARE_KV_NAMESPACE_ID && kv !== raw.CLOUDFLARE_KV_NAMESPACE_ID) {
    problems.push('DENY_LIST namespace id ≠ CLOUDFLARE_KV_NAMESPACE_ID');
  }
  const origins = (staging.vars?.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim());
  if (raw.CHECK_LMS_ORIGIN && !origins.includes(raw.CHECK_LMS_ORIGIN)) {
    problems.push('ALLOWED_ORIGINS does not list CHECK_LMS_ORIGIN');
  }
  if (problems.length) throw new Error(problems.join('; '));
  return `route ${route!.pattern}, bucket ${bucket}, origins ${origins.length}`;
});

// ── 2. The whole configuration, as the service will parse it ────────────────
await check('configuration', () => {
  const parsed = envSchema.safeParse(raw);
  const problems = parsed.success
    ? []
    : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
  const expect = (key: string, want: string, why: string) => {
    if (raw[key] !== want) problems.push(`${key} should be ${want} (${why})`);
  };
  expect('DEPLOYMENT_ENVIRONMENT', 'staging', 'logs, traces, sampling');
  expect('OBJECT_EVENTS_SOURCE', 'cloudflare-queue', 'the backup trigger');
  expect('EDGE_DENY_LIST', 'cloudflare-kv', 'blocks reach the edge');
  expect('STORAGE_REGION', 'auto', 'R2');
  // WEBHOOK_URL and DELIVERY_BASE_URL may point at the test console on this machine
  // (docs/console.md): http on localhost is fine there, nowhere else.
  for (const key of ['WEBHOOK_URL', 'DELIVERY_BASE_URL', 'STORAGE_ENDPOINT']) {
    const value = raw[key];
    if (!value || value.startsWith('https://')) continue;
    if (key !== 'STORAGE_ENDPOINT' && isLocal(value)) continue;
    problems.push(`${key} should be https`);
  }
  if (problems.length) throw new Error(problems.join('; '));
  if (empty.length) {
    throw new Warning(
      `valid, but empty in the file (an empty value is not "unset"; delete or fill): ${empty.join(', ')}`,
    );
  }
  return `${Object.keys(raw).length} variables parse`;
});

// Writing anything needs staging buckets: never a production one by mistake.
const originalsBucket = raw.STORAGE_ORIGINALS_BUCKET ?? '';
const outputsBucket = raw.STORAGE_OUTPUTS_BUCKET ?? '';
if (
  !allowAnyBucket &&
  ![originalsBucket, outputsBucket].every((b) => b.includes('staging'))
) {
  report(
    'fail',
    'bucket names',
    'STORAGE_*_BUCKET must contain "staging" (or pass --allow-any-bucket); nothing was written',
  );
  finish();
}

try {
  storage = new S3StorageService(config, new SystemClock());
} catch (error) {
  report('fail', 'storage client', message(error));
}
const s3 = () =>
  new S3Client({
    endpoint: setting('STORAGE_ENDPOINT'),
    region: setting('STORAGE_REGION'),
    forcePathStyle: setting('STORAGE_FORCE_PATH_STYLE'),
    credentials: {
      accessKeyId: setting('STORAGE_ACCESS_KEY_ID'),
      secretAccessKey: setting('STORAGE_SECRET_ACCESS_KEY'),
    },
  });

// ── 3. Storage: put, head, delete ───────────────────────────────────────────
for (const role of ['originals', 'outputs'] as const) {
  await check(
    `storage: ${role} bucket ${role === 'originals' ? originalsBucket : outputsBucket}`,
    async () => {
      if (!storage) throw new Skip('no storage client');
      const location = { bucket: role, key: probeKey(`${role}.txt`) };
      const body = Buffer.from(`check:staging ${run}\n`);
      await storage.putObject({ ...location, body, contentType: 'text/plain' });
      try {
        const head = await storage.headObject(location);
        if (head?.sizeBytes !== body.length)
          throw new Error('HEAD did not return the object just written');
      } finally {
        await storage.deleteObject(location);
      }
      if (await storage.headObject(location))
        throw new Error('the object is still there after DELETE');
      return 'put, head, delete';
    },
  );
}
await check('storage: endpoint', () => {
  const endpoint = new URL(setting('STORAGE_ENDPOINT') ?? 'https://invalid');
  const presign = raw.STORAGE_PRESIGN_ENDPOINT
    ? new URL(raw.STORAGE_PRESIGN_ENDPOINT)
    : endpoint;
  if (!presign.hostname.endsWith('.r2.cloudflarestorage.com')) {
    throw new Warning(
      'presigned URLs do not point at <account>.r2.cloudflarestorage.com: a proxied custom domain refuses bodies over 100 MB (docs/storage-providers.md)',
    );
  }
  return 'presigned URLs go to the R2 endpoint';
});

// ── 4. Presigned uploads, as a browser makes them ───────────────────────────
await check('presigned single PUT', async () => {
  if (!storage) throw new Skip('no storage client');
  const location = {
    bucket: 'originals' as const,
    key: probeKey('single.bin'),
  };
  const body = randomBytes(64 * 1024);
  const put = await storage.presignPut({
    ...location,
    contentType: 'application/octet-stream',
    contentLength: body.length,
    expiresInSeconds: 300,
  });
  try {
    const response = await fetch(put.url, {
      method: 'PUT',
      headers: put.headers,
      body: new Uint8Array(body),
      signal: timeout(60_000),
    });
    if (!response.ok) throw new Error(`PUT answered ${response.status}`);
    const head = await storage.headObject(location);
    if (head?.sizeBytes !== body.length)
      throw new Error('the uploaded object has another size');
  } finally {
    await storage.deleteObject(location).catch(() => undefined);
  }
  return '64 KiB';
});

await check('presigned multipart upload', async () => {
  if (!storage) throw new Skip('no storage client');
  const location = {
    bucket: 'originals' as const,
    key: probeKey('multipart.bin'),
  };
  const parts = [randomBytes(5 * 1024 * 1024), randomBytes(1024)];
  const { uploadId } = await storage.createMultipartUpload({
    ...location,
    contentType: 'application/octet-stream',
  });
  let completed = false;
  try {
    const urls = await storage.presignUploadParts({
      ...location,
      uploadId,
      partNumbers: [1, 2],
      expiresInSeconds: 300,
    });
    for (const [i, part] of urls.entries()) {
      const response = await fetch(part.url, {
        method: 'PUT',
        body: new Uint8Array(parts[i]!),
        signal: timeout(120_000),
      });
      if (!response.ok)
        throw new Error(
          `part ${part.partNumber}: PUT answered ${response.status}`,
        );
    }
    const listed = await storage.listUploadedParts({ ...location, uploadId });
    if (listed.length !== 2)
      throw new Error(`storage lists ${listed.length} parts, not 2`);
    await storage.completeMultipartUpload({
      ...location,
      uploadId,
      parts: listed,
    });
    completed = true;
    const head = await storage.headObject(location);
    const size = parts[0]!.length + parts[1]!.length;
    if (head?.sizeBytes !== size)
      throw new Error('the completed object has another size');
  } finally {
    if (!completed)
      await storage
        .abortMultipartUpload({ ...location, uploadId })
        .catch(() => undefined);
    await storage.deleteObject(location).catch(() => undefined);
  }
  return 'create, 2 presigned parts, list, complete';
});

// ── 5. CORS on the originals bucket (browser uploads) ───────────────────────
await check('CORS on the originals bucket', async () => {
  const origin = raw.CHECK_LMS_ORIGIN;
  if (!origin)
    throw new Skip(
      'set CHECK_LMS_ORIGIN (the LMS front end origin) to check CORS',
    );
  // The rules, when the token may read them (an object-only token may not: then the real
  // preflight below decides alone).
  let rulesNote = 'rules not readable with this token';
  const client = s3();
  try {
    const cors = await client.send(
      new GetBucketCorsCommand({ Bucket: originalsBucket }),
      { abortSignal: timeout() },
    );
    const rule = cors.CORSRules?.find(
      (r) =>
        (r.AllowedOrigins ?? []).some((o) => o === origin || o === '*') &&
        (r.AllowedMethods ?? []).includes('PUT'),
    );
    if (!rule) throw new Error(`no rule allows PUT from ${origin}`);
    const headers = (rule.AllowedHeaders ?? []).map((h) => h.toLowerCase());
    if (!headers.includes('content-type') && !headers.includes('*')) {
      throw new Error('the rule does not allow the content-type header');
    }
    rulesNote = 'rule present';
  } catch (error) {
    if (missingConfig(error)) {
      throw new Error(
        `no CORS configuration on ${originalsBucket} (setup doc §2)`,
      );
    }
    if (!accessDenied(error)) throw error;
  } finally {
    client.destroy();
  }
  if (!storage) throw new Skip('no storage client for the preflight');
  const put = await storage.presignPut({
    bucket: 'originals',
    key: probeKey('cors.bin'),
    contentType: 'application/octet-stream',
    contentLength: 1,
    expiresInSeconds: 60,
  });
  const preflight = await fetch(put.url, {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'PUT',
      'Access-Control-Request-Headers': 'content-type',
    },
    signal: timeout(),
  });
  const allowed = preflight.headers.get('access-control-allow-origin');
  if (!preflight.ok || (allowed !== origin && allowed !== '*')) {
    throw new Error(
      `the preflight from ${origin} is refused (${preflight.status})`,
    );
  }
  return `the browser's preflight for PUT from ${origin} passes (${rulesNote})`;
});

// ── 6. Lifecycle rules (docs/storage-lifecycle.md) ──────────────────────────
for (const [bucket, wantsVideoRule] of [
  [originalsBucket, true],
  [outputsBucket, false],
] as const) {
  await check(`lifecycle rules on ${bucket}`, async () => {
    const client = s3();
    try {
      const out = await client.send(
        new GetBucketLifecycleConfigurationCommand({ Bucket: bucket }),
        {
          abortSignal: timeout(),
        },
      );
      const rules = (out.Rules ?? []).filter((r) => r.Status === 'Enabled');
      const abortDays = rules
        .map((r) => r.AbortIncompleteMultipartUpload?.DaysAfterInitiation)
        .filter((d): d is number => typeof d === 'number');
      if (abortDays.length === 0)
        throw new Error('no rule aborts incomplete multipart uploads');
      const notes: string[] = [
        `abort multipart after ${Math.min(...abortDays)} d`,
      ];
      const problems: string[] = [];
      if (Math.min(...abortDays) > 3)
        problems.push('abort after 3 days, not more');
      if (wantsVideoRule) {
        const video = rules.find(
          (r) =>
            (r.Filter?.Prefix ?? r.Prefix) === 'originals/video/' &&
            (r.Transitions ?? []).length > 0,
        );
        if (video)
          notes.push(
            `originals/video/ → ${video.Transitions![0]!.StorageClass} after ${video.Transitions![0]!.Days} d`,
          );
        else
          problems.push(
            'no originals/video/ transition (fine only without Infrequent Access)',
          );
      }
      if (problems.length)
        throw new Warning(`${notes.join(', ')}; ${problems.join('; ')}`);
      return notes.join(', ');
    } catch (error) {
      if (missingConfig(error)) {
        throw new Error(`no lifecycle rules on ${bucket} (setup doc §3)`);
      }
      if (!accessDenied(error)) throw error;
      throw new Warning(
        `this token can't read lifecycle rules (expected for an object-only token): npx wrangler r2 bucket lifecycle list ${bucket}`,
      );
    } finally {
      client.destroy();
    }
  });
}

// ── 7. The queue: an upload under originals/ arrives as an event ────────────
await check(
  'object event: an upload under originals/ reaches the queue',
  async () => {
    if (!storage) throw new Skip('no storage client');
    const source = new CloudflareQueueObjectEventSource(config);
    const location = ObjectKeys.original('document', `ast_${ulid()}`);
    const body = Buffer.from('%PDF-1.7\n% check:staging\n%%EOF\n');
    const putAt = Date.now();
    await storage.putObject({
      ...location,
      body,
      contentType: 'application/pdf',
    });
    let foreign = 0;
    let outsidePrefix = 0;
    try {
      for (;;) {
        const messages = await source.receive(10);
        const ours = messages.filter(
          (m) =>
            m.kind === 'event' &&
            (m.event.key === location.key ||
              m.event.key.startsWith(`check-staging/${run}/`)),
        );
        outsidePrefix += ours.filter(
          (m) => m.kind === 'event' && m.event.key !== location.key,
        ).length;
        foreign += messages.length - ours.length;
        await source.acknowledge(ours.map((m) => m.receipt));
        const hit = ours.find(
          (m) => m.kind === 'event' && m.event.key === location.key,
        );
        if (hit && hit.kind === 'event') {
          if (hit.event.bucket !== originalsBucket) {
            throw new Error(
              `the event names bucket ${hit.event.bucket}, not ${originalsBucket}`,
            );
          }
          const detail = `arrived after ${((Date.now() - putAt) / 1000).toFixed(1)} s, pulled and acknowledged`;
          const notes = [
            outsidePrefix
              ? `${outsidePrefix} event(s) for keys outside originals/: the rule's prefix filter is missing`
              : '',
            foreign
              ? `${foreign} other message(s) left for the worker (their attempt count went up by one)`
              : '',
          ].filter(Boolean);
          if (notes.length) throw new Warning(`${detail}; ${notes.join('; ')}`);
          return detail;
        }
        if (Date.now() - putAt > eventTimeoutMs) {
          throw new Error(
            `no event within ${eventTimeoutMs / 1000} s: check the bucket's notification rule (object-create, prefix originals/) and its queue`,
          );
        }
        if (messages.length === 0) await sleep(2000);
      }
    } finally {
      await storage.deleteObject(location).catch(() => undefined);
    }
  },
);

await check('queue consumer and dead-letter queue', async () => {
  const account = required('CLOUDFLARE_ACCOUNT_ID');
  const base = setting('CLOUDFLARE_API_BASE_URL').replace(/\/+$/, '');
  const queueId = required('CLOUDFLARE_QUEUE_ID');
  const response = await fetch(
    `${base}/accounts/${encodeURIComponent(account)}/queues/${encodeURIComponent(queueId)}`,
    {
      headers: { Authorization: `Bearer ${required('CLOUDFLARE_API_TOKEN')}` },
      signal: timeout(),
    },
  );
  if (!response.ok)
    throw new Error(`reading the queue answered ${response.status}`);
  const queue = ((await response.json()) as { result?: QueueInfo }).result;
  const consumer = queue?.consumers?.find((c) => c.type === 'http_pull');
  const problems: string[] = [];
  if (!consumer) problems.push('no HTTP pull consumer');
  const retries = consumer?.settings?.max_retries;
  if (consumer && retries !== 5)
    problems.push(`max retries ${retries ?? '?'}, expected 5`);
  if (consumer && !consumer.dead_letter_queue)
    problems.push('no dead-letter queue');
  const retention = queue?.settings?.message_retention_period;
  const configured = setting('CLOUDFLARE_QUEUE_MESSAGE_RETENTION_SECONDS');
  if (retention !== undefined && retention !== configured) {
    problems.push(
      `retention ${retention} s ≠ CLOUDFLARE_QUEUE_MESSAGE_RETENTION_SECONDS ${configured}`,
    );
  }
  if (raw.CLOUDFLARE_DLQ_QUEUE_ID) {
    const depth = await new CloudflareDeadLetterQueue(config).depth();
    if (depth > 0) problems.push(`the DLQ holds ${depth} message(s)`);
  } else {
    problems.push(
      'CLOUDFLARE_DLQ_QUEUE_ID is not set: the DLQ alert has no data',
    );
  }
  if (problems.length) {
    if (!consumer) throw new Error(problems.join('; '));
    throw new Warning(problems.join('; '));
  }
  return `HTTP pull, ${retries} retries, DLQ ${consumer!.dead_letter_queue}, DLQ empty`;
});

// ── 8. KV: the deny list Streaming writes and the Worker reads ──────────────
await check('KV deny list: write and read', async () => {
  const account = required('CLOUDFLARE_ACCOUNT_ID');
  const namespace = required('CLOUDFLARE_KV_NAMESPACE_ID');
  const token = required('CLOUDFLARE_KV_API_TOKEN');
  const base = setting('CLOUDFLARE_API_BASE_URL').replace(/\/+$/, '');
  const assetId = `ast_${ulid()}`;
  await new CloudflareKvEdgeDenyList(config).block({
    assetId,
    ttlMs: 60_000,
    reason: 'check:staging',
    blockedBy: 'check-staging',
    at: new Date(),
  });
  const url = `${base}/accounts/${encodeURIComponent(account)}/storage/kv/namespaces/${encodeURIComponent(namespace)}/values/${encodeURIComponent(`asset:${assetId}`)}`;
  const auth = { Authorization: `Bearer ${token}` };
  try {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(url, { headers: auth, signal: timeout() });
      if (response.ok) {
        const value = (await response.json()) as { blockedBy?: string };
        if (value.blockedBy !== 'check-staging')
          throw new Error('read back another value');
        return "Streaming's adapter wrote a 60 s entry; read back; deleted";
      }
      if (attempt >= 5)
        throw new Error(`reading it back answered ${response.status}`);
      await sleep(1000);
    }
  } finally {
    await fetch(url, {
      method: 'DELETE',
      headers: auth,
      signal: timeout(),
    }).catch(() => undefined);
  }
});

// ── 9. The Worker on its custom domain ──────────────────────────────────────
await check('Worker on its domain', async () => {
  if (raw.DELIVERY_BASE_URL && isLocal(raw.DELIVERY_BASE_URL)) {
    throw new Skip(
      "DELIVERY_BASE_URL is the test console's local edge; the real Worker needs a domain (setup doc §9)",
    );
  }
  const base = required('DELIVERY_BASE_URL').replace(/\/+$/, '');
  const kid = required('DELIVERY_SIGNING_KEY_ID');
  const secret = required('DELIVERY_SIGNING_SECRET');
  const host = new URL(base).host;
  const root = await fetch(`${base}/`, { signal: timeout() });
  const rootBody = await root.text();
  if (root.status !== 404 || !rootBody.includes('"not_found"')) {
    throw new Error(
      `${host}/ answered ${root.status} without the Worker's {"error":"not_found"}: is the Worker on this domain?`,
    );
  }
  if (!storage)
    throw new Skip(`${host} answers; no storage client for the rest`);
  const assetId = `ast_${ulid()}`;
  const location = ObjectKeys.hlsMaster(assetId, 1);
  const body = `#EXTM3U\n# check:staging ${run}\n`;
  await storage.putObject({
    ...location,
    body: Buffer.from(body),
    contentType: 'application/vnd.apple.mpegurl',
  });
  const exp = Math.floor(Date.now() / 1000) + 300;
  const url = (sid: string, token?: string) =>
    `${base}/play/${assetId}/v1/${token ?? signDeliveryToken({ aid: assetId, scp: 'play', pv: 1, exp, kid, sid }, secret)}/master.m3u8`;
  const origin = raw.CHECK_LMS_ORIGIN;
  try {
    const first = await fetch(url('check-a'), {
      headers: origin ? { Origin: origin } : {},
      signal: timeout(),
    });
    const text = await first.text();
    if (first.status !== 200) {
      const error = /"error":"([a-z_]+)"/.exec(text)?.[1] ?? 'none';
      const hint: Record<string, string> = {
        unknown_key:
          'DELIVERY_KEYS lacks DELIVERY_SIGNING_KEY_ID: npm run staging:worker-secret',
        bad_signature:
          'DELIVERY_KEYS holds another secret for this key id: npm run staging:worker-secret',
        not_found:
          'the Worker reads another bucket than STORAGE_OUTPUTS_BUCKET (wrangler.jsonc r2_buckets)',
        misconfigured:
          'DELIVERY_KEYS is missing or invalid: npm run staging:worker-secret',
      };
      throw new Error(
        `a valid token got ${first.status} (${error}): ${hint[error] ?? 'see docs/delivery.md'}`,
      );
    }
    if (text !== body)
      throw new Error('the Worker served other bytes than the test object');
    const notes = [
      `a valid token plays (${first.headers.get('x-edge-cache') ?? 'no X-Edge-Cache'})`,
    ];
    const problems: string[] = [];
    if (origin && first.headers.get('access-control-allow-origin') !== origin) {
      problems.push(`no CORS for ${origin} (ALLOWED_ORIGINS)`);
    }
    let cache = '';
    for (let i = 0; i < 3 && cache !== 'HIT'; i++) {
      const again = await fetch(url(`check-b${i}`), { signal: timeout() });
      await again.arrayBuffer();
      cache = again.headers.get('x-edge-cache') ?? '';
    }
    if (cache === 'HIT') notes.push('a second viewer is an edge cache HIT');
    else
      problems.push(
        `a second viewer got ${cache || 'no X-Edge-Cache'}, not HIT (the Cache API needs the custom domain)`,
      );
    const forged = await fetch(
      url(
        'x',
        `v1.${Buffer.from('{}').toString('base64url')}.${'A'.repeat(43)}`,
      ),
      { signal: timeout() },
    );
    await forged.arrayBuffer();
    if (forged.status !== 403)
      problems.push(`a forged token got ${forged.status}, not 403`);
    else notes.push('a forged token is refused');
    if (problems.length)
      throw new Warning(`${notes.join('; ')}; ${problems.join('; ')}`);
    return `${host}: ${notes.join('; ')}`;
  } finally {
    await storage.deleteObject(location).catch(() => undefined);
  }
});

finish();

// ── Helpers ──────────────────────────────────────────────────────────────────
function finish(): never {
  const count = (s: Status) => results.filter((r) => r.status === s).length;
  console.log(
    `\n${count('pass')} passed, ${count('warn')} warnings, ${count('fail')} failed, ${count('skip')} skipped`,
  );
  storage?.onModuleDestroy();
  process.exit(count('fail') > 0 ? 1 : 0);
}

/** The bucket has no such configuration (S3 NoSuchCORSConfiguration, NoSuchLifecycleConfiguration). */
function missingConfig(error: unknown): boolean {
  const name = (error as { name?: string }).name ?? '';
  return /^NoSuch(CORS|Lifecycle)Configuration$/.test(name);
}

/** An http(s) URL on this machine (the test console). */
function isLocal(url: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** S3 "AccessDenied" (or 401/403): the token may not read this bucket setting. */
function accessDenied(error: unknown): boolean {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  const status = e.$metadata?.httpStatusCode;
  return e.name === 'AccessDenied' || status === 401 || status === 403;
}

interface WranglerEnv {
  routes?: { pattern: string; custom_domain?: boolean }[];
  r2_buckets?: { binding: string; bucket_name: string }[];
  kv_namespaces?: { binding: string; id: string }[];
  vars?: Record<string, string>;
}

interface QueueInfo {
  settings?: { message_retention_period?: number };
  consumers?: {
    type?: string;
    dead_letter_queue?: string;
    settings?: { max_retries?: number };
  }[];
}

/** JSON with comments (wrangler.jsonc): strips // and /* *\/ outside strings, trailing commas. */
function parseJsonc(text: string): unknown {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === '\\') out += text[++i] ?? '';
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
      if (i === 0) break;
    } else {
      out += ch;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}
