/**
 * Webhook delivery to Main (ADR 022): the outbox dispatcher against PostgreSQL, sending over
 * real HTTP to a fake Main that verifies every signature the way Main must.
 */
import { Logger, type INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { CoreModule } from '../src/common/core.module.js';
import { EventPublisher } from '../src/common/events/event-publisher.port.js';
import { IdGenerator } from '../src/common/id/id-generator.js';
import { RequestContext } from '../src/common/request-context/request-context.js';
import { AppConfigModule } from '../src/config/config.module.js';
import { PrismaModule } from '../src/lib/database/prisma.module.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { WebhookEndpointSettings } from '../src/lib/webhooks/http-webhook-publisher.js';
import { TelemetryModule } from '../src/lib/telemetry/telemetry.module.js';
import { WebhooksModule } from '../src/lib/webhooks/webhooks.module.js';
import { AssetRepository } from '../src/module/asset/application/ports/asset.repository.js';
import { AssetModule } from '../src/module/asset/asset.module.js';
import { Asset } from '../src/module/asset/domain/asset.js';
import { DeliverOutboxBatch } from '../src/module/outbox/application/deliver-outbox-batch.js';
import { OutboxSettings } from '../src/module/outbox/application/outbox-settings.js';
import { OutboxStore } from '../src/module/outbox/application/outbox-store.port.js';
import { OutboxDispatcher } from '../src/module/outbox/interfaces/jobs/outbox-dispatcher.js';
import { OutboxJobsModule } from '../src/module/outbox/outbox-jobs.module.js';
import { bearer, createApiApp, serviceToken } from './support/api-app.js';
import { resetDatabase } from './support/database.js';
import { FakeMain } from './support/fake-main.js';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const KEY_A = {
  id: 'wh-2026-11',
  secret: 'Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5',
};
const KEY_B = {
  id: 'wh-2026-12',
  secret: 'cGx1Z2h4eXp6eXRoZnVnYmxpbmt3aWJibGV3b2JibGU=',
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const WAIT = { timeout: 15_000, interval: 50 };

function defaultSettings(): Mutable<OutboxSettings> {
  return {
    dispatcherEnabled: false,
    batchSize: 50,
    concurrency: 10,
    leaseMs: 5_000,
    requestTimeoutMs: 1_000,
    poll: { busyMs: 50, idleMinMs: 100, idleMaxMs: 200 },
    retry: { scheduleMs: [300], jitter: 0, windowMs: 60_000 },
    misconfiguredAlertAfter: 3,
    replayMaxEvents: 10_000,
    retention: { sentMs: 30 * 86_400_000, deadMs: 90 * 86_400_000 },
  };
}

describe('Webhooks to Main (outbox dispatcher, fake Main)', () => {
  const main = new FakeMain();
  const endpoint: Mutable<WebhookEndpointSettings> = {
    url: undefined,
    keyId: KEY_A.id,
    secret: KEY_A.secret,
    timeoutMs: 1_000,
  };
  const settings = defaultSettings();
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let assets: AssetRepository;
  let ids: IdGenerator;
  let store: OutboxStore;
  let dispatchers: OutboxDispatcher[];
  let alerts: string[];

  beforeAll(async () => {
    await main.start();
    endpoint.url = main.url;
    moduleRef = await Test.createTestingModule({
      imports: [
        AppConfigModule,
        CoreModule,
        PrismaModule,
        TelemetryModule.forRoot('worker'),
        WebhooksModule,
        AssetModule,
        OutboxJobsModule,
      ],
    })
      .overrideProvider(WebhookEndpointSettings)
      .useValue(endpoint)
      .overrideProvider(OutboxSettings)
      .useValue(settings)
      .compile();
    moduleRef.useLogger(false);
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    assets = moduleRef.get(AssetRepository);
    ids = moduleRef.get(IdGenerator);
    store = moduleRef.get(OutboxStore);
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
    main.received.length = 0;
    main.maxInFlightPerEvent = 0;
    main.secrets = { [KEY_A.id]: KEY_A.secret };
    main.answer = () => ({ status: 204 });
    await main.start(); // after a test that stopped it
    Object.assign(endpoint, { keyId: KEY_A.id, secret: KEY_A.secret });
    Object.assign(settings, defaultSettings());
    dispatchers = [moduleRef.get(OutboxDispatcher)];
    alerts = [];
    vi.spyOn(Logger.prototype, 'error').mockImplementation((message) => {
      alerts.push(String(message));
    });
  });

  afterEach(async () => {
    await Promise.all(dispatchers.map((d) => d.stop()));
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await main.stop();
    await moduleRef.close();
  });

  const dispatcher = () => dispatchers[0]!;
  const rows = () =>
    prisma.outboxEvent.findMany({
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  const row = (id: string) =>
    prisma.outboxEvent.findUniqueOrThrow({ where: { id } });

  /** An image asset moved to `uploaded`: one `asset.uploaded` event (version 2). */
  async function uploaded(): Promise<{ asset: Asset; eventId: string }> {
    const asset = Asset.create({
      id: ids.generate('ast'),
      type: 'image',
      at: new Date(),
    });
    await assets.create(asset);
    asset.transitionTo('uploaded', { at: new Date() });
    await assets.save(asset);
    const [event] = await prisma.outboxEvent.findMany({
      where: { assetId: asset.id },
    });
    return { asset, eventId: event!.id };
  }

  /** Moves an uploaded asset on to processing, then failed: two more events. */
  async function processedAndFailed(asset: Asset): Promise<void> {
    asset.transitionTo('queued', { at: new Date() });
    asset.transitionTo('processing', { at: new Date() });
    await assets.save(asset);
    asset.transitionTo('failed', { at: new Date(), errorCode: 'CORRUPT_FILE' });
    await assets.save(asset);
  }

  it('delivers every event, signed, with the documented envelope', async () => {
    const { asset, eventId } = await RequestContext.run(
      { correlationId: 'req-from-main-1' },
      () => uploaded(),
    );
    await processedAndFailed(asset);

    await dispatcher().pollOnce();

    const events = await rows();
    expect(events.map((e) => [e.eventType, e.assetVersion, e.status])).toEqual([
      ['asset.uploaded', 2, 'sent'],
      ['asset.processing.started', 4, 'sent'],
      ['asset.processing.failed', 5, 'sent'],
    ]);
    expect(main.received).toHaveLength(3);
    expect(main.received.every((r) => r.verified.ok)).toBe(true);
    const failed = main.received.find(
      (r) => r.body.eventType === 'asset.processing.failed',
    )!;
    expect(failed.body).toEqual({
      eventId: events[2]!.id,
      eventType: 'asset.processing.failed',
      schemaVersion: 1,
      occurredAt: events[2]!.occurredAt.toISOString(),
      assetId: asset.id,
      assetVersion: 5,
      data: {
        status: 'failed',
        assetType: 'image',
        errorCode: 'CORRUPT_FILE',
        errorMessage: 'The file is damaged or cannot be read.',
      },
    });
    expect(failed.headers).toMatchObject({
      'content-type': 'application/json',
      'x-streaming-key-id': KEY_A.id,
      'x-streaming-event-id': events[2]!.id,
      'x-streaming-event-type': 'asset.processing.failed',
      // No request caused it (a worker step): the event id stands in.
      'x-correlation-id': events[2]!.id,
    });
    // The upload came from a request: its correlation id travels with the event.
    expect(main.verifiedFor(eventId)[0]!.headers['x-correlation-id']).toBe(
      'req-from-main-1',
    );
    expect(events[0]).toMatchObject({
      attempts: 1,
      lastStatusCode: 204,
      sentAt: expect.any(Date),
      leaseOwner: null,
      leasedUntil: null,
    });
  });

  it('sends events created while Main was down once it is back', async () => {
    await main.stop();
    const created = [await uploaded(), await uploaded(), await uploaded()];
    dispatcher().start();

    await vi.waitFor(async () => {
      const events = await rows();
      expect(events.every((e) => e.attempts >= 1)).toBe(true);
      expect(events[0]!.lastError).toMatch(/^Request failed/);
    }, WAIT);
    expect(main.received).toHaveLength(0);

    await main.start();
    await vi.waitFor(async () => {
      expect((await rows()).every((e) => e.status === 'sent')).toBe(true);
    }, WAIT);

    for (const { eventId } of created) {
      expect(main.verifiedFor(eventId)).toHaveLength(1);
    }
    expect(main.received).toHaveLength(3);
  });

  it('re-signs a retry with a fresh timestamp, keeping the event id', async () => {
    settings.retry = { scheduleMs: [1_500], jitter: 0, windowMs: 60_000 };
    let calls = 0;
    main.answer = () => ({ status: ++calls === 1 ? 500 : 204 });
    const { eventId } = await uploaded();
    dispatcher().start();

    await vi.waitFor(async () => {
      expect((await row(eventId)).status).toBe('sent');
    }, WAIT);

    const [first, second] = main.received;
    expect(main.received).toHaveLength(2);
    expect(first!.verified.ok && second!.verified.ok).toBe(true);
    expect(second!.eventId).toBe(first!.eventId);
    expect(second!.rawBody).toBe(first!.rawBody);
    expect(second!.timestamp).toBeGreaterThan(first!.timestamp);
    expect(second!.headers['x-streaming-signature']).not.toBe(
      first!.headers['x-streaming-signature'],
    );
    expect(await row(eventId)).toMatchObject({
      attempts: 2,
      lastStatusCode: 204,
    });
  });

  it.each([400, 410, 422])(
    'makes an event dead at once on %i, and alerts',
    async (status) => {
      main.answer = () => ({ status });
      const { eventId } = await uploaded();

      await dispatcher().pollOnce();

      expect(await row(eventId)).toMatchObject({
        status: 'dead',
        attempts: 1,
        lastStatusCode: status,
        deadAt: expect.any(Date),
        lastError: `Main rejected the event (HTTP ${status})`,
      });
      expect(main.received).toHaveLength(1);
      expect(alerts).toEqual([
        expect.stringMatching(
          new RegExp(`^ALERT webhook dead: Event ${eventId}`),
        ),
      ]);
    },
  );

  it('retries a 500, a 401 and a timeout', async () => {
    const answers = new Map<string, { status: number; delayMs?: number }>();
    main.answer = (r) => answers.get(r.body.assetId as string)!;
    const [a, b, c] = [await uploaded(), await uploaded(), await uploaded()];
    answers.set(a.asset.id, { status: 500 });
    answers.set(b.asset.id, { status: 401 });
    answers.set(c.asset.id, { status: 204, delayMs: 2_000 }); // past the 1 s timeout
    const before = Date.now();

    await dispatcher().pollOnce();

    const expectRetry = async (
      eventId: string,
      statusCode: number | null,
      error: RegExp,
    ) => {
      const event = await row(eventId);
      expect(event).toMatchObject({
        status: 'pending',
        attempts: 1,
        lastStatusCode: statusCode,
        lastError: expect.stringMatching(error),
        leaseOwner: null,
      });
      expect(event.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(
        before + 300,
      );
    };
    await expectRetry(a.eventId, 500, /^HTTP 500$/);
    await expectRetry(b.eventId, 401, /^HTTP 401$/);
    await expectRetry(c.eventId, null, /^No response within 1000 ms$/);
  });

  it('alerts on a run of 401/403/404 answers (likely misconfiguration)', async () => {
    main.answer = () => ({ status: 404 });
    for (let i = 0; i < 3; i++) await uploaded();

    await dispatcher().pollOnce();

    expect(alerts).toEqual([
      expect.stringMatching(/^ALERT webhook endpoint likely misconfigured/),
    ]);
  });

  it('honours Retry-After on a 429', async () => {
    let calls = 0;
    main.answer = () =>
      ++calls === 1
        ? { status: 429, headers: { 'retry-after': '2' } }
        : { status: 204 };
    const { eventId } = await uploaded();
    dispatcher().start();

    await vi.waitFor(async () => {
      expect((await row(eventId)).status).toBe('sent');
    }, WAIT);

    const [first, second] = main.received;
    // The schedule says 300 ms; Main asked for 2 s.
    expect(second!.receivedAt - first!.receivedAt).toBeGreaterThanOrEqual(
      1_900,
    );
  });

  it('does not let a dead event hold back a later event for the same asset', async () => {
    main.answer = (r) => ({
      status: r.body.eventType === 'asset.uploaded' ? 422 : 204,
    });
    const { asset, eventId } = await uploaded();
    await processedAndFailed(asset);

    await dispatcher().pollOnce();

    const events = await rows();
    expect(events.map((e) => [e.id === eventId, e.status])).toEqual([
      [true, 'dead'],
      [false, 'sent'],
      [false, 'sent'],
    ]);
  });

  it('never has two dispatchers send the same event at once', async () => {
    settings.batchSize = 4;
    settings.concurrency = 2;
    main.answer = () => ({ status: 204, delayMs: 40 });
    const created = [];
    for (let i = 0; i < 24; i++) created.push(await uploaded());
    // A second worker process: its own dispatcher, the same database.
    const second = new OutboxDispatcher(
      moduleRef.get(DeliverOutboxBatch),
      moduleRef.get(EventPublisher),
      settings,
    );
    dispatchers.push(second);
    expect(second.owner).not.toBe(dispatcher().owner);

    dispatcher().start();
    second.start();
    await vi.waitFor(async () => {
      expect((await rows()).every((e) => e.status === 'sent')).toBe(true);
    }, WAIT);

    expect(main.maxInFlightPerEvent).toBe(1);
    for (const { eventId } of created) {
      expect(main.verifiedFor(eventId)).toHaveLength(1);
    }
  });

  it('after a crash, sends the claimed batch once its lease expires, exactly once', async () => {
    const created = [await uploaded(), await uploaded()];
    // A worker claims the batch, then dies before sending anything.
    const claimed = await store.claim({
      owner: 'crashed-worker',
      limit: 50,
      leaseMs: 1_500,
    });
    expect(claimed).toHaveLength(2);

    expect((await dispatcher().pollOnce()).claimed).toBe(0); // the lease is live
    await sleep(1_600);
    expect(await dispatcher().pollOnce()).toMatchObject({
      claimed: 2,
      delivered: 2,
    });

    for (const { eventId } of created) {
      expect(main.verifiedFor(eventId)).toHaveLength(1);
      expect(await row(eventId)).toMatchObject({ status: 'sent', attempts: 1 });
    }
    // The dead worker's late write changes nothing: it no longer holds the lease.
    await expect(
      store.markRetry({
        id: created[0]!.eventId,
        owner: 'crashed-worker',
        attempts: 1,
        nextAttemptAt: new Date(),
        error: 'late',
      }),
    ).resolves.toBe(false);
    expect((await row(created[0]!.eventId)).status).toBe('sent');
  });

  describe('replay (admin API)', () => {
    let api: INestApplication<App>;
    const admin = () => bearer(serviceToken({ scope: 'streaming:admin' }));

    beforeAll(async () => {
      api = await createApiApp({
        override: (builder) =>
          builder.overrideProvider(OutboxSettings).useValue({
            ...defaultSettings(),
            replayMaxEvents: 3,
          }),
      });
    });
    afterAll(() => api.close());

    const replay = (body: object, authorization = admin()) =>
      request(api.getHttpServer())
        .post('/internal/v1/admin/events/replay')
        .set('Authorization', authorization)
        .send(body);

    async function deadEvents(count: number) {
      main.answer = () => ({ status: 422 });
      const created = [];
      for (let i = 0; i < count; i++) created.push(await uploaded());
      await dispatcher().pollOnce();
      expect((await rows()).every((e) => e.status === 'dead')).toBe(true);
      main.answer = () => ({ status: 204 });
      return created;
    }

    it('counts on a dry run, then resends with the same event id', async () => {
      const [first] = await deadEvents(2);
      const range = {
        from: new Date(Date.now() - 60_000).toISOString(),
        to: new Date(Date.now() + 60_000).toISOString(),
      };

      await replay({ ...range, dryRun: true }).expect(200, {
        matched: 2,
        replayed: 0,
        dryRun: true,
      });
      expect((await rows()).every((e) => e.status === 'dead')).toBe(true);

      await replay({ assetId: first!.asset.id }).expect(200, {
        matched: 1,
        replayed: 1,
        dryRun: false,
      });
      expect(await row(first!.eventId)).toMatchObject({
        status: 'pending',
        attempts: 0,
        deadAt: null,
        lastError: null,
      });

      await dispatcher().pollOnce();

      expect(await row(first!.eventId)).toMatchObject({
        status: 'sent',
        attempts: 1,
      });
      const sends = main.received.filter((r) => r.eventId === first!.eventId);
      expect(sends.map((r) => r.verified.ok)).toEqual([true, true]); // dead, then replayed
      expect(sends[1]!.rawBody).toBe(sends[0]!.rawBody);
    });

    it('refuses more events than one call may replay', async () => {
      await deadEvents(4);
      const res = await replay({
        from: new Date(Date.now() - 60_000).toISOString(),
        to: new Date(Date.now() + 60_000).toISOString(),
      }).expect(422);

      expect(res.body).toMatchObject({
        errorCode: 'REPLAY_TOO_LARGE',
        details: { matched: 4, maxEvents: 3 },
      });
      expect((await rows()).every((e) => e.status === 'dead')).toBe(true);
    });

    it('requires the streaming:admin scope', async () => {
      const [first] = await deadEvents(1);

      const res = await replay({ assetId: first!.asset.id }, bearer()).expect(
        403,
      );

      expect(res.body.errorCode).toBe('INSUFFICIENT_SCOPE');
      expect((await row(first!.eventId)).status).toBe('dead');
    });
  });

  it('rotates the signing key without losing an event', async () => {
    const before = await uploaded();
    await dispatcher().pollOnce();
    expect(main.verifiedFor(before.eventId)[0]!.verified).toEqual({
      ok: true,
      keyId: KEY_A.id,
    });

    // 1. Main adds the new key; 2. Streaming switches to it.
    main.secrets = { [KEY_A.id]: KEY_A.secret, [KEY_B.id]: KEY_B.secret };
    Object.assign(endpoint, { keyId: KEY_B.id, secret: KEY_B.secret });
    const during = await uploaded();
    await dispatcher().pollOnce();
    expect(main.verifiedFor(during.eventId)[0]!.verified).toEqual({
      ok: true,
      keyId: KEY_B.id,
    });

    // 3. A day later Main drops the old key: the new one still verifies …
    main.secrets = { [KEY_B.id]: KEY_B.secret };
    const after = await uploaded();
    await dispatcher().pollOnce();
    expect((await row(after.eventId)).status).toBe('sent');

    // … and anything still signed with the old key is refused (401: retried, not lost).
    Object.assign(endpoint, { keyId: KEY_A.id, secret: KEY_A.secret });
    const stale = await uploaded();
    await dispatcher().pollOnce();
    expect(await row(stale.eventId)).toMatchObject({
      status: 'pending',
      lastStatusCode: 401,
    });
  });
});
