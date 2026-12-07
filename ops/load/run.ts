/**
 * Load tests (ADR 027 §5, docs/load-testing.md) on a local load stack: docker-compose.e2e.yml
 * + ops/load/docker-compose.load.yml (production timings, the worker limited to a "size"),
 * Compose project `light-stream-load`. Local or staging only, never production. The first
 * run of each is a recorded baseline (docs/capacity.md), not pass/fail.
 *
 *   npm run load -- api-uploads [--rate 25] [--duration 3m]       k6: create + complete
 *   npm run load -- webhooks [--rate 6] [--duration 5m]           k6 + fake Main: event lag
 *   npm run load -- documents [--count 300] [--sizes 2:2g]        docs/min per worker, queue wait
 *   npm run load -- video --source lecture-2h-1080p|uhd-hdr-1h [--sizes 2:2g,4:3g]
 *   npm run load -- down                                          removes the load stack
 *
 * Results go to ops/load/results/ (git-ignored). Needs Docker and FFmpeg on the host.
 */
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  closeSync,
  statSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { generateServiceKeyPair } from '../../scripts/service-auth/keys.js';
import { TEST_CURRENT_KID } from '../../test/support/service-auth-env.js';
import { serviceClaims, signToken } from '../../scripts/service-auth/jwt.js';

// ── The run's environment, before the E2E helpers read it ────────────────────
// The run's service-token key, under the kid the E2E client signs with.
const key = generateServiceKeyPair(TEST_CURRENT_KID);
Object.assign(process.env, {
  E2E_COMPOSE_PROJECT: 'light-stream-load',
  E2E_COMPOSE_EXTRA_FILES: 'ops/load/docker-compose.load.yml',
  SERVICE_AUTH_CURRENT_KID: key.kid,
  SERVICE_AUTH_CURRENT_PUBLIC_KEY: key.publicKeyBase64,
  TEST_SERVICE_AUTH_CURRENT_PRIVATE_KEY: key.privateKeyPem,
  E2E_WEBHOOK_SECRET: randomBytes(32).toString('base64url'),
  E2E_DELIVERY_SECRET: randomBytes(32).toString('base64url'),
  E2E_CLOUDFLARE_TOKEN: randomBytes(24).toString('base64url'),
  E2E_LOG_LEVEL: 'warn',
});

const { e2eSettings } = await import('../../test/e2e/support/e2e-env.js');
const { composeSync, waitForStackReady } =
  await import('../../test/e2e/support/stack.js');
const { FakeMain } = await import('../../test/support/fake-main.js');
const { StreamingClient, presignedPut } =
  await import('../../test/e2e/support/streaming-client.js');

const settings = e2eSettings();
// Presigned URLs name host.docker.internal (so k6, in a container, can use them); from this
// host the runner connects to MinIO's published port instead, keeping the signed Host header.
const storageConnect = `127.0.0.1:${settings.ports.minio}`;
const api = new StreamingClient(settings, { storageConnect });
const RESULTS = resolve('ops/load/results');
const MEDIA = resolve('node_modules/.cache/load-media');
const FFMPEG = process.env.FFMPEG_PATH ?? 'ffmpeg';
const K6_IMAGE = 'grafana/k6:2.4.0';

const [scenario = 'help', ...rest] = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 && rest[i + 1] ? rest[i + 1]! : fallback;
};
const sizes = () =>
  flag('sizes', '2:2g')
    .split(',')
    .map((s) => {
      const [cpus, memory] = s.split(':');
      return { cpus: cpus!, memory: memory! };
    });

/** A long-lived token as Main signs it (the load stack allows 2 h). */
const longToken = (scope = 'streaming:internal') =>
  signToken({
    key: key.privateKeyPem,
    kid: key.kid,
    claims: serviceClaims({ scope, lifetimeSeconds: 7000 }),
  });

function log(message: string) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`);
}

function save(name: string, result: unknown): string {
  mkdirSync(RESULTS, { recursive: true });
  const file = join(
    RESULTS,
    `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
  );
  writeFileSync(file, JSON.stringify(result, null, 2));
  return file;
}

// ── The stack ─────────────────────────────────────────────────────────────────
async function startStack(
  size: { cpus: string; memory: string },
  build: boolean,
) {
  process.env.LOAD_WORKER_CPUS = size.cpus;
  process.env.LOAD_WORKER_MEMORY = size.memory;
  log(`Starting the load stack (worker: ${size.cpus} CPU, ${size.memory})`);
  composeSync(['down', '-v', '--remove-orphans']);
  composeSync([
    'up',
    '-d',
    '--wait',
    'postgres',
    'redis',
    'minio',
    'toxiproxy',
  ]);
  execFileSync(
    process.execPath,
    [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'],
    {
      env: { ...process.env, DATABASE_URL: settings.databaseUrl },
      stdio: 'pipe',
    },
  );
  const { S3Client, CreateBucketCommand } = await import('@aws-sdk/client-s3');
  const s3 = new S3Client({
    endpoint: settings.storage.endpoint,
    region: settings.storage.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: settings.storage.accessKeyId,
      secretAccessKey: settings.storage.secretAccessKey,
    },
  });
  for (const Bucket of [settings.storage.originals, settings.storage.outputs]) {
    await s3.send(new CreateBucketCommand({ Bucket })).catch(() => undefined);
  }
  s3.destroy();
  composeSync([
    'up',
    '-d',
    '--wait',
    ...(build ? ['--build'] : []),
    'api',
    'worker',
  ]);
  await waitForStackReady();
}

/** Recreates the worker with another size (the rest of the stack keeps running). */
function resizeWorker(size: { cpus: string; memory: string }) {
  process.env.LOAD_WORKER_CPUS = size.cpus;
  process.env.LOAD_WORKER_MEMORY = size.memory;
  log(`Worker size: ${size.cpus} CPU, ${size.memory}`);
  composeSync([
    'up',
    '-d',
    '--wait',
    '--no-deps',
    '--force-recreate',
    'worker',
  ]);
}

async function startMain() {
  const main = new FakeMain({
    host: settings.fakeHost,
    port: settings.ports.fakeMain,
  });
  main.secrets = { [settings.secrets.webhookKeyId]: settings.secrets.webhook };
  await main.start();
  return main;
}

/**
 * Runs a k6 script in a container on the load stack's network. Asynchronous on purpose: the
 * fake Main lives in this process and must keep answering webhooks while k6 runs.
 */
async function k6(
  script: string,
  env: Record<string, string>,
): Promise<Record<string, unknown>> {
  mkdirSync(RESULTS, { recursive: true });
  const child = spawn(
    'docker',
    [
      'run',
      '--rm',
      '--network',
      'light-stream-load_default',
      '-v',
      `${resolve('ops/load/k6')}:/scripts:ro`,
      '-v',
      `${RESULTS}:/results`,
      ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      K6_IMAGE,
      'run',
      '--quiet',
      `/scripts/${script}`,
    ],
    { stdio: 'inherit' },
  );
  const [code] = (await once(child, 'exit')) as [number | null];
  // 99: a threshold was crossed. The targets are reported, not enforced (a baseline).
  if (code === 99)
    log(`${script}: a target was missed (k6 exit 99); results kept`);
  else if (code !== 0) throw new Error(`k6 exited with ${code}`);
  return JSON.parse(
    readFileSync(join(RESULTS, script.replace('.js', '.json')), 'utf8'),
  ) as Record<string, unknown>;
}

const trend = (summary: Record<string, unknown>, metric: string) =>
  (summary.metrics as Record<string, { values: Record<string, number> }>)[
    metric
  ]?.values ?? {};

// ── Scenarios ───────────────────────────────────────────────────────────────
async function apiUploads() {
  await startStack(sizes()[0]!, rest.includes('--build'));
  // --api-only: the worker stopped, so the API's latency is measured without processing
  // competing for the same machine (a diagnostic; the default is the realistic mix).
  const apiOnly = rest.includes('--api-only');
  if (apiOnly) composeSync(['stop', 'worker']);
  const rate = flag('rate', '25');
  const summary = await k6('api-uploads.js', {
    API_URL: 'http://api:3000/internal/v1',
    SERVICE_TOKEN: longToken(),
    RATE: rate,
    DURATION: flag('duration', '3m'),
  });
  const result = {
    scenario: 'api-uploads',
    workerRunning: !apiOnly,
    iterationsPerSecond: Number(rate),
    apiRequestsPerSecond: Number(rate) * 2,
    createUploadMs: trend(summary, 'create_upload_ms'),
    completeUploadMs: trend(summary, 'complete_upload_ms'),
    httpReqFailed: trend(summary, 'http_req_failed'),
    failures: trend(summary, 'upload_failures'),
    iterations: trend(summary, 'iterations'),
  };
  log(`Saved ${save('api-uploads', result)}`);
  console.log(JSON.stringify(result, null, 2));
}

async function webhooks() {
  await startStack(sizes()[0]!, rest.includes('--build'));
  const main = await startMain();
  const lags: number[] = [];
  const answer = main.answer;
  main.answer = (request) => {
    lags.push(Date.now() - Date.parse(String(request.body.occurredAt)));
    return answer(request);
  };
  let maxOutboxLag = 0;
  const sampler = setInterval(() => {
    void fetch(settings.workerMetricsUrl)
      .then((r) => r.text())
      .then((text) => {
        const m = /^streaming_outbox_oldest_due_seconds (\S+)/m.exec(text);
        if (m) maxOutboxLag = Math.max(maxOutboxLag, Number(m[1]));
      })
      .catch(() => undefined);
  }, 2000);
  const started = Date.now();
  const rate = flag('rate', '6');
  await k6('api-uploads.js', {
    API_URL: 'http://api:3000/internal/v1',
    SERVICE_TOKEN: longToken(),
    RATE: rate,
    DURATION: flag('duration', '5m'),
  });
  const loadSeconds = (Date.now() - started) / 1000;
  // Let the tail drain.
  const deadline = Date.now() + 120_000;
  let last = -1;
  while (Date.now() < deadline && lags.length !== last) {
    last = lags.length;
    await new Promise((r) => setTimeout(r, 10_000));
  }
  clearInterval(sampler);
  await main.stop();
  lags.sort((a, b) => a - b);
  const pct = (p: number) =>
    lags[Math.min(lags.length - 1, Math.floor(p * lags.length))] ?? 0;
  const result = {
    scenario: 'webhooks',
    uploadsPerSecond: Number(rate),
    events: lags.length,
    eventsPerMinute: Math.round((lags.length / loadSeconds) * 60),
    lagMs: {
      p50: pct(0.5),
      p95: pct(0.95),
      p99: pct(0.99),
      max: lags.at(-1) ?? 0,
    },
    maxOutboxOldestDueSeconds: maxOutboxLag,
    verified: main.received.every((r) => r.verified.ok),
  };
  log(`Saved ${save('webhooks', result)}`);
  console.log(JSON.stringify(result, null, 2));
}

/** A ~2 MB PDF (valid: the padding is PDF comments). */
function paddedPdf(): Buffer {
  const head = '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n';
  const pad = `%${'x'.repeat(1022)}\n`.repeat(2048);
  return Buffer.from(`${head}${pad}trailer\n<< /Root 1 0 R >>\n%%EOF\n`);
}

async function documents() {
  const count = Number(flag('count', '300'));
  const results = [];
  let first = true;
  for (const size of sizes()) {
    if (first) await startStack(size, rest.includes('--build'));
    else resizeWorker(size);
    first = false;
    const pdf = paddedPdf();
    let maxWaitSeconds = 0;
    const sampler = setInterval(() => {
      void api
        .call<{ items: { queue: string; oldestWaitingSeconds: number }[] }>(
          'GET',
          '/admin/queues',
          {
            scope: 'streaming:admin',
          },
        )
        .then((r) => {
          const doc = r.body.items?.find((q) => q.queue === 'document');
          if (doc)
            maxWaitSeconds = Math.max(maxWaitSeconds, doc.oldestWaitingSeconds);
        })
        .catch(() => undefined);
    }, 1000);
    log(
      `Uploading ${count} documents (${(pdf.length / 1e6).toFixed(1)} MB each)`,
    );
    const ids: string[] = [];
    const started = Date.now();
    const queue = Array.from({ length: count }, (_, i) => i);
    await Promise.all(
      Array.from({ length: 16 }, async () => {
        while (queue.shift() !== undefined) {
          const created = await api.upload({
            type: 'document',
            fileName: 'load.pdf',
            contentType: 'application/pdf',
            bytes: pdf,
          });
          ids.push(created.assetId);
        }
      }),
    );
    const uploaded = Date.now();
    for (const id of ids)
      await api.waitForStatus(id, ['ready', 'failed'], 60 * 60_000);
    const done = Date.now();
    clearInterval(sampler);
    const minutes = (done - started) / 60_000;
    results.push({
      worker: size,
      documents: count,
      bytesEach: pdf.length,
      uploadSeconds: (uploaded - started) / 1000,
      totalSeconds: (done - started) / 1000,
      documentsPerMinute: Math.round(count / minutes),
      maxQueueWaitSeconds: maxWaitSeconds,
    });
    log(JSON.stringify(results.at(-1)));
  }
  log(`Saved ${save('documents', { scenario: 'documents', results })}`);
}

// ── Video benchmarks ─────────────────────────────────────────────────────────
const SOURCES = {
  /** A 2 h lecture: a still "slide" with a small moving "speaker" and a clock, 1080p30. */
  'lecture-2h-1080p': {
    seconds: 2 * 3600,
    chunkSeconds: 600,
    args: (seconds: number) => [
      '-f',
      'lavfi',
      '-i',
      `color=c=0xF4F4F0:s=1920x1080:r=30:d=${seconds}`,
      '-f',
      'lavfi',
      '-i',
      `testsrc2=s=480x270:r=30:d=${seconds}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=220:sample_rate=48000:d=${seconds}`,
      '-filter_complex',
      '[0][1]overlay=x=W-w-40:y=H-h-40,drawbox=x=120:y=120:w=1100:h=60:color=0x223355:t=fill,drawbox=x=120:y=240:w=900:h=24:color=0x888888:t=fill,drawbox=x=120:y=300:w=950:h=24:color=0x888888:t=fill[v]',
      '-map',
      '[v]',
      '-map',
      '2:a',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-b:v',
      '4M',
      '-maxrate',
      '4M',
      '-bufsize',
      '8M',
      '-pix_fmt',
      'yuv420p',
      '-g',
      '60',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
    ],
  },
  /** A 1 h 4K HDR10 source (PQ, BT.2020, 10-bit HEVC): tone-mapped by the pipeline. */
  'uhd-hdr-1h': {
    seconds: 3600,
    chunkSeconds: 300,
    args: (seconds: number) => [
      '-f',
      'lavfi',
      '-i',
      `testsrc2=s=3840x2160:r=24:d=${seconds}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=330:sample_rate=48000:d=${seconds}`,
      '-c:v',
      'libx265',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p10le',
      '-x265-params',
      'hdr10=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:log-level=error',
      '-color_primaries',
      'bt2020',
      '-color_trc',
      'smpte2084',
      '-colorspace',
      'bt2020nc',
      '-b:v',
      '12M',
      '-tag:v',
      'hvc1',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
    ],
  },
} as const;

/** Generates one chunk and loops it (stream copy) to the full length: minutes, not hours. */
function source(name: keyof typeof SOURCES): string {
  const spec = SOURCES[name];
  const file = join(MEDIA, `${name}.mp4`);
  if (existsSync(file)) return file;
  mkdirSync(MEDIA, { recursive: true });
  const chunk = join(MEDIA, `${name}-chunk.mp4`);
  log(`Generating a ${spec.chunkSeconds} s chunk of ${name}`);
  execFileSync(
    FFMPEG,
    ['-v', 'error', '-y', ...spec.args(spec.chunkSeconds), chunk],
    { stdio: 'inherit' },
  );
  const loops = Math.ceil(spec.seconds / spec.chunkSeconds) - 1;
  log(`Looping it to ${spec.seconds} s`);
  execFileSync(
    FFMPEG,
    [
      '-v',
      'error',
      '-y',
      '-stream_loop',
      String(loops),
      '-i',
      chunk,
      '-c',
      'copy',
      '-t',
      String(spec.seconds),
      '-movflags',
      '+faststart',
      file,
    ],
    { stdio: 'inherit' },
  );
  return file;
}

/** Create → part PUTs read from the file (never whole in memory) → complete. */
async function uploadFile(file: string): Promise<string> {
  const size = statSync(file).size;
  const created = await api.createUpload({
    type: 'video',
    fileName: file.split(/[\\/]/).pop()!,
    contentType: 'video/mp4',
    sizeBytes: size,
  });
  if (created.upload.mode !== 'multipart')
    throw new Error('Expected multipart');
  const { partSizeBytes, partCount } = created.upload;
  const fd = openSync(file, 'r');
  try {
    for (let first = 1; first <= partCount; first += 20) {
      const numbers = Array.from(
        { length: Math.min(20, partCount - first + 1) },
        (_, i) => first + i,
      );
      const { parts } = await api.expect<{
        parts: { partNumber: number; url: string }[];
      }>(200, 'POST', `/uploads/${created.uploadId}/parts`, {
        body: { partNumbers: numbers },
      });
      for (const part of parts) {
        const start = (part.partNumber - 1) * partSizeBytes;
        const length = Math.min(partSizeBytes, size - start);
        const buffer = Buffer.alloc(length);
        readSync(fd, buffer, 0, length, start);
        await presignedPut(part.url, buffer, {}, { connect: storageConnect });
      }
    }
  } finally {
    closeSync(fd);
  }
  await api.complete(created.uploadId);
  return created.assetId;
}

async function video() {
  const name = flag('source', 'lecture-2h-1080p') as keyof typeof SOURCES;
  if (!(name in SOURCES)) throw new Error(`Unknown source ${name}`);
  const file = source(name);
  const results = [];
  let first = true;
  for (const size of sizes()) {
    if (first) await startStack(size, rest.includes('--build'));
    else resizeWorker(size);
    first = false;
    const started = Date.now();
    log(`Uploading ${name} (${(statSync(file).size / 1e9).toFixed(2)} GB)`);
    const assetId = await uploadFile(file);
    const uploaded = Date.now();
    log(`Processing ${assetId}`);
    const asset = await api.waitForStatus(
      assetId,
      ['ready', 'failed'],
      24 * 3600_000,
    );
    const done = Date.now();
    const history = await api.history(assetId);
    const job = history.jobs[0]!;
    const processingSeconds = (done - uploaded) / 1000;
    const durationSeconds = SOURCES[name].seconds;
    results.push({
      source: name,
      worker: size,
      status: asset.status,
      errorCode: asset.errorCode,
      uploadSeconds: (uploaded - started) / 1000,
      processingSeconds,
      realtimeFactor: Number((durationSeconds / processingSeconds).toFixed(2)),
      videoMinutesPerHour: Math.round(
        (durationSeconds / 60) * (3600 / processingSeconds),
      ),
      tasks: job.tasks.map((t) => ({
        name: t.name,
        status: t.status,
        attempts: t.attempts,
      })),
      history: job,
    });
    log(JSON.stringify({ ...results.at(-1), history: undefined }));
  }
  log(`Saved ${save(`video-${name}`, { scenario: 'video', results })}`);
}

// ── Main ───────────────────────────────────────────────────────────────────
const scenarios: Record<string, () => Promise<void>> = {
  'api-uploads': apiUploads,
  webhooks,
  documents,
  video,
  down: () => {
    composeSync(['down', '-v', '--remove-orphans']);
    return Promise.resolve();
  },
};
const run = scenarios[scenario];
if (!run) {
  console.log(readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
  process.exit(scenario === 'help' ? 0 : 1);
}
try {
  await run();
} finally {
  if (scenario !== 'down' && !rest.includes('--keep')) {
    log('Removing the load stack (pass --keep to keep it)');
    composeSync(['down', '-v', '--remove-orphans']);
  }
}
