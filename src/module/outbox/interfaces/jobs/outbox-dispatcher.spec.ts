import type { EventPublisher } from '../../../../common/events/event-publisher.port.js';
import type {
  BatchReport,
  DeliverOutboxBatch,
} from '../../application/deliver-outbox-batch.js';
import type { OutboxSettings } from '../../application/outbox-settings.js';
import { OutboxDispatcher } from './outbox-dispatcher.js';

/**
 * The dispatcher's pacing (ADR 022 §6): the busy interval after every round that found work,
 * a growing idle wait after empty rounds.
 */
describe('OutboxDispatcher pacing', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function dispatcher(claims: number[]) {
    const calls: number[] = [];
    const deliver = {
      execute: () => {
        calls.push(Date.now());
        const claimed = claims.shift() ?? 0;
        return Promise.resolve({
          claimed,
          delivered: claimed,
          retried: 0,
          dead: 0,
          released: 0,
        } satisfies BatchReport);
      },
    } as unknown as DeliverOutboxBatch;
    const settings = {
      dispatcherEnabled: true,
      batchSize: 50,
      concurrency: 10,
      poll: { busyMs: 1000, idleMinMs: 2000, idleMaxMs: 5000 },
    } as unknown as OutboxSettings;
    const publisher = { name: 'fake', enabled: true } as EventPublisher;
    const instance = new OutboxDispatcher(deliver, publisher, settings);
    return { instance, calls };
  }

  it('waits the busy interval after each round with work, then backs off while idle', async () => {
    const start = Date.now();
    const { instance, calls } = dispatcher([50, 50, 3, 0, 0, 0]);
    instance.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    // Busy: 1 s after each of the three rounds with work; idle: 2 s, then 3 s (× 1.5).
    await vi.advanceTimersByTimeAsync(8000);
    expect(calls.map((t) => t - start)).toEqual([
      0, 1000, 2000, 3000, 5000, 8000,
    ]);

    await instance.stop();
  });

  it('waits the busy interval between rounds with work', async () => {
    const start = Date.now();
    const { instance, calls } = dispatcher([10, 10, 10]);
    instance.start();

    await vi.advanceTimersByTimeAsync(2000);
    expect(calls.map((t) => t - start)).toEqual([0, 1000, 2000]);

    await instance.stop();
  });
});
