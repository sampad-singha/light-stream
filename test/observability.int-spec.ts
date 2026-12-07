/**
 * Observability end to end (ADR 026): a trace started by Main continues through the API, the
 * queue job and the webhook; log lines carry the trace and the request context, with secrets
 * redacted; `/metrics` is on each health port and never on the API port; the admin views
 * need `streaming:admin`, and run-now respects the maintenance lease.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Queue } from 'bullmq';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { ContextAwareLogger } from '../src/common/logging/context-aware-logger.js';
import {
  METRIC_DEFINITIONS,
  METRICS,
  seriesNames,
} from '../src/common/telemetry/metric-catalog.js';
import type { Env } from '../src/config/env.schema.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import {
  JobQueueSettings,
  jobQueueSettingsFromEnv,
} from '../src/lib/jobs/job-queue-settings.js';
import { WebhookEndpointSettings } from '../src/lib/webhooks/http-webhook-publisher.js';
import { ObjectKeys } from '../src/module/asset/domain/object-keys.js';
import { ProcessingJobConsumer } from '../src/module/asset/interfaces/jobs/processing-job.consumer.js';
import { ApiMetricsServer } from '../src/module/health/api-metrics-server.js';
import { MaintenanceJobConsumer } from '../src/module/maintenance/interfaces/maintenance-job.consumer.js';
import { DeliverOutboxBatch } from '../src/module/outbox/application/deliver-outbox-batch.js';
import { WorkerModule } from '../src/runtime/worker.module.js';
import { StoragePort } from '../src/common/storage/storage.port.js';
import { bearer, createApiApp, serviceToken } from './support/api-app.js';
import { resetDatabase } from './support/database.js';
import { FakeMain } from './support/fake-main.js';
import { deleteOriginals } from './support/originals.js';
import { clearTestQueues } from './support/setup-redis.js';
import { TEST_JOB_QUEUE_PREFIX } from './support/test-env.js';

const PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
);
const WEBHOOK_KEY = {
  id: 'wh-observability',
  secret: 'b2JzZXJ2YWJpbGl0eS10ZXN0LXNlY3JldC0wMTIzNDU2Nzg5',
};
const TRACE_ID = randomBytes(16).toString('hex');
const CORRELATION_ID = 'main-observability-1';
const traceparent = () => `00-${TRACE_ID}-${randomBytes(8).toString('hex')}-01`;
const traceIdOf = (header: unknown) =>
  typeof header === 'string' ? header.split('-')[1] : undefined;
const ADMIN = () => bearer(serviceToken({ scope: 'streaming:admin' }));

describe('Observability (ADR 026)', () => {
  const main = new FakeMain();
  let api: INestApplication<App>;
  let worker: INestApplication<App>;
  let prisma: PrismaService;
  let maintenanceQueue: Queue;
  /** Every JSON log line written while the suite runs. */
  const logs: Record<string, unknown>[] = [];
  let restoreStdout: () => void;

  beforeAll(async () => {
    await main.start();
    main.secrets = { [WEBHOOK_KEY.id]: WEBHOOK_KEY.secret };
    await clearTestQueues(process.env.REDIS_URL);

    api = await createApiApp();
    const workerRef = await Test.createTestingModule({
      imports: [WorkerModule],
    })
      .overrideProvider(WebhookEndpointSettings)
      .useValue({
        url: main.url,
        keyId: WEBHOOK_KEY.id,
        secret: WEBHOOK_KEY.secret,
        timeoutMs: 2_000,
      } satisfies WebhookEndpointSettings)
      .overrideProvider(JobQueueSettings)
      .useFactory({
        inject: [ConfigService],
        factory: (config: ConfigService<Env, true>) =>
          Object.assign(jobQueueSettingsFromEnv(config), {
            backoff: { baseMs: 100, maxMs: 400, jitter: 0 },
          }),
      })
      .compile();
    worker = workerRef.createNestApplication<INestApplication<App>>();
    // The runtimes' logger, in JSON, with every level: what operators read.
    worker.useLogger(
      new ContextAwareLogger({
        json: true,
        logLevels: ['debug', 'log', 'warn', 'error', 'fatal'],
        service: {
          name: 'streaming-worker',
          version: 'test',
          environment: 'test',
        },
        secretValues: [WEBHOOK_KEY.secret],
      }),
    );
    restoreStdout = captureJsonLines(logs);
    await worker.init();
    prisma = worker.get(PrismaService);
    await resetDatabase(prisma);
    maintenanceQueue = new Queue('maintenance', {
      prefix: TEST_JOB_QUEUE_PREFIX,
      connection: { url: process.env.REDIS_URL! },
    });
  });

  afterAll(async () => {
    await worker.get(ProcessingJobConsumer).stop();
    await worker.get(MaintenanceJobConsumer).stop();
    const storage = worker.get(StoragePort);
    for (const { id } of await prisma.asset.findMany({
      select: { id: true },
    })) {
      await deleteOriginals(storage, id);
      await storage.deletePrefix(ObjectKeys.outputsPrefix(id));
    }
    await maintenanceQueue.close();
    await worker.close();
    await api.close();
    await main.stop();
    // Last: the shutdown's own log lines are JSON too.
    restoreStdout();
  });

  /** The state the first test leaves for the rest: one processed, delivered asset. */
  let assetId: string;
  let jobId: string;

  describe('one upload, one trace: Main → API → queue job → webhook', () => {
    it('keeps Main’s trace id and correlation id all the way to the webhook', async () => {
      const server = api.getHttpServer();
      const created = await request(server)
        .post('/internal/v1/uploads')
        .set('Authorization', bearer())
        .set('Idempotency-Key', randomUUID())
        .set('traceparent', traceparent())
        .set('X-Correlation-Id', CORRELATION_ID)
        .send({
          assetType: 'document',
          fileName: 'Week 1.pdf',
          contentType: 'application/pdf',
          sizeBytes: PDF.length,
        })
        .expect(201);
      assetId = created.body.assetId;
      const put = await fetch(created.body.upload.url, {
        method: 'PUT',
        headers: created.body.upload.headers,
        body: new Uint8Array(PDF),
      });
      expect(put.status).toBe(200);

      await request(server)
        .post(`/internal/v1/uploads/${created.body.uploadId}/complete`)
        .set('Authorization', bearer())
        .set('traceparent', traceparent())
        .set('X-Correlation-Id', CORRELATION_ID)
        .send({})
        .expect(200);

      // The queue job carries the trace and the correlation id.
      const job = await prisma.processingJob.findFirstOrThrow({
        where: { assetId },
      });
      jobId = job.id;
      const queued = new Queue('document', {
        prefix: TEST_JOB_QUEUE_PREFIX,
        connection: { url: process.env.REDIS_URL! },
      });
      try {
        const data = (await queued.getJob(jobId))!.data as Record<
          string,
          { traceparent?: string } | string
        >;
        expect(
          traceIdOf((data._trace as { traceparent: string }).traceparent),
        ).toBe(TRACE_ID);
        expect(data._correlationId).toBe(CORRELATION_ID);
      } finally {
        await queued.close();
      }

      // The worker runs it in the same trace.
      worker.get(ProcessingJobConsumer).start();
      await vi.waitFor(
        async () =>
          expect(
            (
              await prisma.processingJob.findUniqueOrThrow({
                where: { id: jobId },
              })
            ).status,
          ).toBe('succeeded'),
        { timeout: 30_000, interval: 50 },
      );

      // Every event, from the API's and the worker's changes, stores it…
      const rows = await prisma.outboxEvent.findMany({
        where: { assetId },
        orderBy: { assetVersion: 'asc' },
      });
      expect(rows.map((r) => r.eventType)).toEqual([
        'asset.uploaded',
        'asset.processing.started',
        'asset.processing.completed',
      ]);
      for (const row of rows) {
        expect(traceIdOf(row.traceParent)).toBe(TRACE_ID);
        expect(row.correlationId).toBe(CORRELATION_ID);
      }

      // …and every webhook sends it to Main, from a span of its own.
      const deliver = worker.get(DeliverOutboxBatch);
      await deliver.execute({
        owner: 'observability-test',
        signal: new AbortController().signal,
      });
      const received = main.received.filter(
        (r) => (r.body as { assetId?: string }).assetId === assetId,
      );
      expect(received).toHaveLength(3);
      for (const webhook of received) {
        expect(webhook.verified.ok).toBe(true);
        expect(traceIdOf(webhook.headers.traceparent)).toBe(TRACE_ID);
        expect(webhook.headers.traceparent).not.toBe(
          rows.find((r) => r.id === webhook.eventId)?.traceParent,
        );
        expect(webhook.headers['x-correlation-id']).toBe(CORRELATION_ID);
      }
    });

    it('logs the job with trace_id, span_id, correlationId, assetId and jobId', () => {
      const jobLines = logs.filter((line) => line.jobId === jobId);

      expect(jobLines.length).toBeGreaterThan(0);
      for (const line of jobLines) {
        expect(line).toMatchObject({
          trace_id: TRACE_ID,
          span_id: expect.stringMatching(/^[0-9a-f]{16}$/),
          correlationId: CORRELATION_ID,
          assetId,
          'service.name': 'streaming-worker',
          'service.version': 'test',
          'deployment.environment': 'test',
        });
      }
    });

    it('never logs a secret it handled', () => {
      const all = JSON.stringify(logs);

      expect(all).not.toContain(WEBHOOK_KEY.secret);
      expect(all).not.toContain('X-Amz-Signature');
      expect(all).not.toMatch(/v1=[0-9a-f]{64}/);
    });
  });

  describe('/metrics', () => {
    const lines = (body: string) => body.split('\n');
    const exposes = (body: string, series: string) =>
      lines(body).some(
        (line) =>
          line.startsWith(`${series}{`) || line.startsWith(`${series} `),
      );

    it('the worker serves every worker series on its health port', async () => {
      const res = await request(worker.getHttpServer())
        .get('/metrics')
        .expect(200);

      const notYet = new Set<string>([
        // Only with CLOUDFLARE_DLQ_QUEUE_ID set.
        METRICS.objectEventsDlq.name,
        // Labelled by errorCode, so it has series only once a job failed; the failure
        // alerts use streaming_processing_jobs_total, whose failed_* series start at 0.
        METRICS.processingFailures.name,
      ]);
      const missing = METRIC_DEFINITIONS.filter(
        (d) => d.runtimes.includes('worker') && !notYet.has(d.name),
      )
        .flatMap(seriesNames)
        .filter((series) => !exposes(res.text, series));
      expect(missing).toEqual([]);
      expect(res.text).toContain(
        'streaming_processing_jobs_total{pipeline="document",outcome="succeeded"} 1',
      );
      expect(res.text).toContain(
        'streaming_webhook_deliveries_total{outcome="delivered"} 3',
      );
    });

    it('the api serves its series on API_HEALTH_PORT only', async () => {
      const port = api.get(ApiMetricsServer).port!;
      const res = await fetch(`http://127.0.0.1:${port}/metrics`);
      const body = await res.text();

      expect(res.status).toBe(200);
      for (const definition of METRIC_DEFINITIONS) {
        const shown = seriesNames(definition).every((s) => exposes(body, s));
        expect([definition.name, shown]).toEqual([
          definition.name,
          definition.runtimes.includes('api'),
        ]);
      }
      expect(body).toMatch(
        /streaming_http_requests_total\{method="POST",route="[^"]*\/uploads",status_code="201"\} 1/,
      );
      expect((await fetch(`http://127.0.0.1:${port}/health/live`)).status).toBe(
        404,
      );
    });

    it('is not reachable on the API port, with or without a token', async () => {
      for (const path of ['/metrics', '/internal/v1/metrics']) {
        await request(api.getHttpServer()).get(path).expect(404);
        await request(api.getHttpServer())
          .get(path)
          .set('Authorization', ADMIN())
          .expect(404);
      }
    });
  });

  describe('admin views (streaming:admin)', () => {
    const routes = () => [
      ['GET', '/internal/v1/admin/assets?status=ready'],
      ['GET', `/internal/v1/admin/assets/${assetId}/history`],
      ['GET', '/internal/v1/admin/maintenance'],
      ['POST', '/internal/v1/admin/maintenance/purge-tombstones/run'],
      ['GET', '/internal/v1/admin/queues'],
      ['GET', '/internal/v1/admin/outbox?status=dead'],
    ];
    const call = (method: string, path: string, authorization: string) => {
      const server = request(api.getHttpServer());
      const req =
        method === 'GET' ? server.get(path) : server.post(path).send({});
      return req.set('Authorization', authorization);
    };

    it('refuses each to a token without streaming:admin', async () => {
      for (const [method, path] of routes()) {
        const res = await call(method!, path!, bearer());
        expect([path, res.status, res.body.errorCode]).toEqual([
          path,
          403,
          'INSUFFICIENT_SCOPE',
        ]);
      }
    });

    it('answers each with streaming:admin', async () => {
      await prisma.maintenanceLease.deleteMany();
      for (const [method, path] of routes()) {
        const res = await call(method!, path!, ADMIN());
        expect([path, res.status]).toEqual([
          path,
          method === 'POST' ? 202 : 200,
        ]);
      }
    });

    it('shows an asset’s history: jobs with step times, references and events with their delivery', async () => {
      const res = await call(
        'GET',
        `/internal/v1/admin/assets/${assetId}/history`,
        ADMIN(),
      ).expect(200);

      expect(res.body.asset).toMatchObject({ assetId, status: 'ready' });
      expect(res.body.jobs).toHaveLength(1);
      expect(res.body.jobs[0]).toMatchObject({
        jobId,
        status: 'succeeded',
        attempts: 1,
        errorCode: null,
      });
      for (const step of res.body.jobs[0].steps) {
        expect(Date.parse(step.startedAt)).toBeLessThanOrEqual(
          Date.parse(step.completedAt),
        );
      }
      expect(res.body.events.map((e: { status: string }) => e.status)).toEqual([
        'sent',
        'sent',
        'sent',
      ]);
      expect(res.body.eventCount).toBe(3);
      expect(JSON.stringify(res.body)).not.toMatch(
        /outputs\/|originals\/|https?:/,
      );
      await call(
        'GET',
        '/internal/v1/admin/assets/ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW/history',
        ADMIN(),
      ).expect(404);
    });

    it('lists assets by status and errorCode, a page at a time', async () => {
      const ready = await call(
        'GET',
        '/internal/v1/admin/assets?status=ready&limit=1',
        ADMIN(),
      ).expect(200);
      expect(
        ready.body.items.map((a: { assetId: string }) => a.assetId),
      ).toEqual([assetId]);
      const next = await call(
        'GET',
        `/internal/v1/admin/assets?status=ready&limit=1&cursor=${ready.body.nextCursor}`,
        ADMIN(),
      ).expect(200);
      expect(next.body).toEqual({ items: [], nextCursor: null });

      const failed = await call(
        'GET',
        '/internal/v1/admin/assets?status=failed&errorCode=PROCESSING_LOST',
        ADMIN(),
      ).expect(200);
      expect(failed.body).toEqual({ items: [], nextCursor: null });
      await call(
        'GET',
        '/internal/v1/admin/assets?cursor=nope',
        ADMIN(),
      ).expect(400);
    });

    it('lists outbox events by delivery state', async () => {
      const sent = await call(
        'GET',
        `/internal/v1/admin/outbox?status=sent&assetId=${assetId}`,
        ADMIN(),
      ).expect(200);

      expect(sent.body.items).toHaveLength(3);
      expect(sent.body.items[0]).toMatchObject({
        eventType: 'asset.processing.completed',
        status: 'sent',
        attempts: 1,
        lastStatusCode: 204,
      });
    });

    it('shows every queue', async () => {
      const res = await call(
        'GET',
        '/internal/v1/admin/queues',
        ADMIN(),
      ).expect(200);

      expect(res.body.items.map((q: { queue: string }) => q.queue)).toEqual([
        'video',
        'document',
        'image',
        'maintenance',
      ]);
    });
  });

  describe('maintenance run-now respects the lease', () => {
    const run = (job: string, body: object = {}) =>
      request(api.getHttpServer())
        .post(`/internal/v1/admin/maintenance/${job}/run`)
        .set('Authorization', ADMIN())
        .send(body);
    const holdLease = (name: string) =>
      prisma.$executeRaw`
        INSERT INTO maintenance_leases (name, owner, leased_until, last_started_at)
        VALUES (${name}, 'another-worker:1:abc', now() + interval '1 minute', now())
        ON CONFLICT (name) DO UPDATE SET owner = EXCLUDED.owner,
          leased_until = EXCLUDED.leased_until, last_started_at = EXCLUDED.last_started_at`;
    const lease = (name: string) =>
      prisma.maintenanceLease.findUnique({ where: { name } });

    beforeEach(async () => {
      await prisma.maintenanceLease.deleteMany();
      await maintenanceQueue.obliterate({ force: true });
    });

    it('answers 409 while the job runs elsewhere, and enqueues nothing', async () => {
      await holdLease('purge-tombstones');

      const res = await run('purge-tombstones').expect(409);

      expect(res.body).toMatchObject({
        errorCode: 'MAINTENANCE_JOB_RUNNING',
        details: { leasedUntil: expect.any(String) },
      });
      expect(
        await maintenanceQueue.getJob('maintenance-run-purge-tombstones'),
      ).toBeUndefined();
    });

    it('queues a run that takes the lease on a worker, ignoring the schedule gap', async () => {
      // It ran a moment ago: a timer would skip it (80 % of the interval), run-now doesn't.
      await prisma.maintenanceLease.create({
        data: {
          name: 'purge-tombstones',
          lastStartedAt: new Date(),
          lastFinishedAt: new Date(),
          lastResult: 'earlier run',
        },
      });

      const res = await run('purge-tombstones').expect(202);

      expect(res.body).toEqual({
        job: 'purge-tombstones',
        status: 'queued',
        dryRun: null,
      });
      worker.get(MaintenanceJobConsumer).start();
      await vi.waitFor(
        async () =>
          expect((await lease('purge-tombstones'))?.lastResult).toBe(
            '0 tombstone(s) purged',
          ),
        { timeout: 15_000, interval: 50 },
      );
      expect((await lease('purge-tombstones'))?.lastSucceededAt).not.toBeNull();
      const listed = await request(api.getHttpServer())
        .get('/internal/v1/admin/maintenance')
        .set('Authorization', ADMIN())
        .expect(200);
      expect(
        listed.body.items.find(
          (j: { job: string }) => j.job === 'purge-tombstones',
        ),
      ).toMatchObject({
        lastResult: '0 tombstone(s) purged',
        lease: null,
        nextRunAt: expect.any(String),
      });
    });

    it('is skipped on the worker when another instance took the lease meanwhile', async () => {
      await worker.get(MaintenanceJobConsumer).stop();
      await run('purge-tombstones').expect(202);
      await holdLease('purge-tombstones');

      worker.get(MaintenanceJobConsumer).start();
      await vi.waitFor(
        async () =>
          expect(
            await maintenanceQueue.getJobState(
              'maintenance-run-purge-tombstones',
            ),
          ).toBe('completed'),
        { timeout: 15_000, interval: 50 },
      );

      // The holder's lease is untouched: nothing ran here.
      expect(await lease('purge-tombstones')).toMatchObject({
        owner: 'another-worker:1:abc',
        lastResult: null,
      });
    });

    it('passes dryRun to jobs that have one and refuses it elsewhere', async () => {
      const gc = await run('collect-unattached-assets', {
        dryRun: true,
      }).expect(202);
      expect(gc.body.dryRun).toBe(true);
      const job = await maintenanceQueue.getJob(
        'maintenance-run-collect-unattached-assets',
      );
      expect(job?.data).toMatchObject({
        job: 'collect-unattached-assets',
        dryRun: true,
      });

      const refused = await run('purge-tombstones', { dryRun: true }).expect(
        400,
      );
      expect(refused.body.errorCode).toBe('DRY_RUN_NOT_SUPPORTED');
      const unknown = await run('drop-everything').expect(404);
      expect(unknown.body.errorCode).toBe('MAINTENANCE_JOB_NOT_FOUND');
    });
  });
});

/**
 * Records every JSON log line written to stdout or stderr (and keeps them out of the test
 * output); anything else passes through. Returns the restore function.
 */
function captureJsonLines(into: Record<string, unknown>[]): () => void {
  const originals = {
    stdout: process.stdout.write.bind(process.stdout),
    stderr: process.stderr.write.bind(process.stderr),
  };
  for (const stream of ['stdout', 'stderr'] as const) {
    process[stream].write = ((chunk: unknown, ...rest: unknown[]) => {
      const text = String(chunk);
      if (text.startsWith('{"level"')) {
        for (const line of text.split('\n').filter(Boolean)) {
          into.push(JSON.parse(line) as Record<string, unknown>);
        }
        return true;
      }
      return (originals[stream] as (...args: unknown[]) => boolean)(
        chunk,
        ...rest,
      );
    }) as typeof process.stdout.write;
  }
  return () => {
    process.stdout.write = originals.stdout;
    process.stderr.write = originals.stderr;
  };
}
