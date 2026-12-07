import { Logger } from '@nestjs/common';
import { FakeClock } from '../../../../test/support/fake-clock.js';
import {
  EventPublisher,
  type OutgoingEvent,
  type PublishResult,
} from '../../../common/events/event-publisher.port.js';
import { NoopMetrics } from '../../../common/telemetry/metrics.port.js';
import { NoopTracing } from '../../../common/telemetry/tracing.port.js';
import type { OutboxEvent } from '../domain/outbox-event.js';
import { DeliverOutboxBatch } from './deliver-outbox-batch.js';
import type { OutboxSettings } from './outbox-settings.js';
import { OutboxStore } from './outbox-store.port.js';

const NOW = new Date('2026-12-05T12:00:00.000Z');
const S = 1000;

const settings = {
  dispatcherEnabled: true,
  batchSize: 50,
  concurrency: 3,
  leaseMs: 60 * S,
  requestTimeoutMs: 10 * S,
  poll: { busyMs: S, idleMinMs: 2 * S, idleMaxMs: 5 * S },
  retry: { scheduleMs: [10 * S, 30 * S], jitter: 0, windowMs: 24 * 3600 * S },
  misconfiguredAlertAfter: 3,
  replayMaxEvents: 10_000,
  retention: { sentMs: 1, deadMs: 1 },
} satisfies OutboxSettings;

function outboxEvent(
  id: string,
  overrides: Partial<OutboxEvent> = {},
): OutboxEvent {
  return {
    id,
    eventType: 'asset.uploaded',
    schemaVersion: 1,
    assetId: 'ast_1',
    assetVersion: 2,
    payload: { status: 'uploaded', assetType: 'image' },
    occurredAt: NOW,
    correlationId: null,
    traceparent: null,
    tracestate: null,
    attempts: 0,
    deliveryStartedAt: NOW,
    ...overrides,
  };
}

class RecordingStore extends OutboxStore {
  due: OutboxEvent[] = [];
  calls: { method: string; input: object }[] = [];
  leaseKept = true;

  claim(input: { owner: string; limit: number; leaseMs: number }) {
    this.calls.push({ method: 'claim', input });
    return Promise.resolve(this.due.splice(0, input.limit));
  }
  markSent(input: Parameters<OutboxStore['markSent']>[0]) {
    this.calls.push({ method: 'markSent', input });
    return Promise.resolve(this.leaseKept);
  }
  markRetry(input: Parameters<OutboxStore['markRetry']>[0]) {
    this.calls.push({ method: 'markRetry', input });
    return Promise.resolve(this.leaseKept);
  }
  markDead(input: Parameters<OutboxStore['markDead']>[0]) {
    this.calls.push({ method: 'markDead', input });
    return Promise.resolve(this.leaseKept);
  }
  release(input: { ids: readonly string[]; owner: string }) {
    this.calls.push({ method: 'release', input });
    return Promise.resolve(input.ids.length);
  }
  countForReplay() {
    return Promise.resolve(0);
  }
  findStalled() {
    return Promise.resolve({ count: 0, oldestDueAt: null });
  }
  purge() {
    return Promise.resolve(0);
  }
  replay() {
    return Promise.resolve(0);
  }
  stats() {
    return Promise.resolve({ pending: 0, dead: 0, oldestDueSeconds: 0 });
  }
  list() {
    return Promise.resolve([]);
  }
  recorded(method: string) {
    return this.calls.filter((c) => c.method === method).map((c) => c.input);
  }
}

class ScriptedPublisher extends EventPublisher {
  readonly name = 'scripted';
  readonly enabled = true;
  sent: OutgoingEvent[] = [];
  inFlight = 0;
  maxInFlight = 0;
  constructor(
    private readonly answer: (
      event: OutgoingEvent,
      signal: AbortSignal,
    ) => PublishResult | Promise<PublishResult>,
  ) {
    super();
  }
  async publish(event: OutgoingEvent, signal: AbortSignal) {
    this.sent.push(event);
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return await this.answer(event, signal);
    } finally {
      this.inFlight -= 1;
    }
  }
}

const delivered: PublishResult = { outcome: 'delivered', statusCode: 200 };
const failed = (extra: Partial<PublishResult> = {}): PublishResult => ({
  outcome: 'failed',
  statusCode: 500,
  reason: 'HTTP 500',
  endpointRefused: false,
  ...(extra as object),
});

function setup(
  answer: ConstructorParameters<typeof ScriptedPublisher>[0],
  overrides: Partial<OutboxSettings> = {},
) {
  const store = new RecordingStore();
  const publisher = new ScriptedPublisher(answer);
  const clock = new FakeClock(NOW);
  const deliver = new DeliverOutboxBatch(
    store,
    publisher,
    { ...settings, ...overrides },
    clock,
    new NoopTracing(),
    new NoopMetrics(),
  );
  const run = (signal = new AbortController().signal) =>
    deliver.execute({ owner: 'worker-a', signal });
  return { store, publisher, deliver, run, clock };
}

describe('DeliverOutboxBatch', () => {
  let errors: string[];

  beforeEach(() => {
    errors = [];
    vi.spyOn(Logger.prototype, 'error').mockImplementation((message) => {
      errors.push(String(message));
    });
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  });

  afterEach(() => vi.restoreAllMocks());

  it('claims a batch with its lease, sends each event and marks it sent', async () => {
    const { store, publisher, run } = setup(() => delivered);
    store.due = [
      outboxEvent('evt_1', { correlationId: 'req-9' }),
      outboxEvent('evt_2'),
    ];

    await expect(run()).resolves.toEqual({
      claimed: 2,
      delivered: 2,
      retried: 0,
      dead: 0,
      released: 0,
    });
    expect(store.recorded('claim')).toEqual([
      { owner: 'worker-a', limit: 50, leaseMs: 60 * S },
    ]);
    expect(publisher.sent.map((e) => [e.eventId, e.correlationId])).toEqual([
      ['evt_1', 'req-9'],
      ['evt_2', 'evt_2'],
    ]);
    expect(publisher.sent[0]!.envelope).toEqual({
      eventId: 'evt_1',
      eventType: 'asset.uploaded',
      schemaVersion: 1,
      occurredAt: NOW.toISOString(),
      assetId: 'ast_1',
      assetVersion: 2,
      data: { status: 'uploaded', assetType: 'image' },
    });
    expect(store.recorded('markSent')).toEqual([
      { id: 'evt_1', owner: 'worker-a', attempts: 1, statusCode: 200, at: NOW },
      { id: 'evt_2', owner: 'worker-a', attempts: 1, statusCode: 200, at: NOW },
    ]);
  });

  it('sends at most `concurrency` events at once', async () => {
    const { store, publisher, run } = setup(() => delivered);
    store.due = Array.from({ length: 10 }, (_, i) => outboxEvent(`evt_${i}`));

    await run();

    expect(publisher.sent).toHaveLength(10);
    expect(publisher.maxInFlight).toBe(3);
  });

  it('schedules a retry after a failure, keeping Retry-After as a minimum', async () => {
    const { store, run } = setup(() =>
      failed({ statusCode: 429, retryAfterMs: 45 * S }),
    );
    store.due = [outboxEvent('evt_1', { attempts: 1 })];

    await expect(run()).resolves.toMatchObject({ retried: 1 });
    expect(store.recorded('markRetry')).toEqual([
      {
        id: 'evt_1',
        owner: 'worker-a',
        attempts: 2,
        statusCode: 429,
        nextAttemptAt: new Date(NOW.getTime() + 45 * S),
        error: 'HTTP 500',
      },
    ]);
  });

  it('marks a rejected event dead at once and alerts', async () => {
    const { store, run } = setup(() => ({
      outcome: 'rejected',
      statusCode: 422,
      reason: 'Main rejected the event (HTTP 422)',
    }));
    store.due = [outboxEvent('evt_1')];

    await expect(run()).resolves.toMatchObject({ dead: 1 });
    expect(store.recorded('markDead')).toEqual([
      expect.objectContaining({
        id: 'evt_1',
        attempts: 1,
        statusCode: 422,
        error: 'Main rejected the event (HTTP 422)',
      }),
    ]);
    expect(errors).toEqual([
      expect.stringMatching(/^ALERT webhook dead: Event evt_1/),
    ]);
  });

  it('marks an event dead when its next attempt would fall outside the window', async () => {
    const { store, run } = setup(() => failed());
    store.due = [
      outboxEvent('evt_1', {
        attempts: 40,
        deliveryStartedAt: new Date(NOW.getTime() - 24 * 3600 * S + 5 * S),
      }),
    ];

    await expect(run()).resolves.toMatchObject({ dead: 1 });
    expect(store.recorded('markDead')[0]).toMatchObject({
      attempts: 41,
      error: expect.stringMatching(
        /^Not delivered within 24 h \(41 attempts\); last: HTTP 500/,
      ),
    });
  });

  it('alerts once on a run of 401/403/404 answers', async () => {
    const { store, run } = setup(() =>
      failed({ statusCode: 401, reason: 'HTTP 401', endpointRefused: true }),
    );
    store.due = Array.from({ length: 5 }, (_, i) => outboxEvent(`evt_${i}`));

    await run();

    expect(errors.filter((e) => e.includes('misconfigured'))).toHaveLength(1);
  });

  it('gives events back unsent when too little lease is left for a request', async () => {
    const { store, publisher, run } = setup(() => delivered, {
      leaseMs: 12 * S, // < 10 s timeout × 1.25
    });
    store.due = [outboxEvent('evt_1')];

    await expect(run()).resolves.toMatchObject({ claimed: 1, released: 1 });
    expect(publisher.sent).toHaveLength(0);
    expect(store.recorded('release')).toEqual([
      { ids: ['evt_1'], owner: 'worker-a' },
    ]);
  });

  it('on shutdown, gives back unanswered events without counting an attempt', async () => {
    const controller = new AbortController();
    const { store, run } = setup((_event, signal) => {
      controller.abort();
      return signal.aborted
        ? failed({ statusCode: undefined, reason: 'Aborted (shutdown)' })
        : delivered;
    });
    store.due = [
      outboxEvent('evt_1'),
      outboxEvent('evt_2'),
      outboxEvent('evt_3'),
      outboxEvent('evt_4'),
    ];

    const report = await run(controller.signal);

    expect(report).toMatchObject({ claimed: 4, released: 4, retried: 0 });
    expect(store.recorded('markRetry')).toEqual([]);
  });

  it('counts a publisher that throws as a failed attempt', async () => {
    const { store, run } = setup(() => {
      throw new Error('no endpoint');
    });
    store.due = [outboxEvent('evt_1')];

    await expect(run()).resolves.toMatchObject({ claimed: 1, retried: 1 });
    expect(store.recorded('markRetry')[0]).toMatchObject({
      attempts: 1,
      error: 'Publisher error: no endpoint',
    });
  });

  it('keeps going when recording a result fails (the lease expires, it is sent again)', async () => {
    const { store, run } = setup(() => delivered);
    store.due = [outboxEvent('evt_1'), outboxEvent('evt_2')];
    let calls = 0;
    store.markSent = (input) => {
      store.calls.push({ method: 'markSent', input });
      calls += 1;
      return calls === 1
        ? Promise.reject(new Error('db down'))
        : Promise.resolve(true);
    };

    await expect(run()).resolves.toMatchObject({ claimed: 2, delivered: 1 });
    expect(errors).toEqual([
      expect.stringMatching(/Recording the result of event evt_1 failed/),
    ]);
  });
});
