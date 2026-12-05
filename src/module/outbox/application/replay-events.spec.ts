import { Logger } from '@nestjs/common';
import { FakeClock } from '../../../../test/support/fake-clock.js';
import { ReplayTooLargeError } from '../domain/errors.js';
import type { OutboxSettings } from './outbox-settings.js';
import type { OutboxStore, ReplayFilter } from './outbox-store.port.js';
import { ReplayEvents } from './replay-events.js';

const NOW = new Date('2026-12-05T12:00:00.000Z');
const filter: ReplayFilter = { assetId: 'ast_1', statuses: ['dead'] };

function setup(matched: number, replayMaxEvents = 100) {
  const store = {
    countForReplay: vi.fn().mockResolvedValue(matched),
    replay: vi.fn().mockResolvedValue(matched),
  };
  const replay = new ReplayEvents(
    store as unknown as OutboxStore,
    { replayMaxEvents } as OutboxSettings,
    new FakeClock(NOW),
  );
  const run = (dryRun: boolean) =>
    replay.execute({ filter, dryRun, requestedBy: 'admin-app' });
  return { store, run };
}

describe('ReplayEvents', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('a dry run only counts', async () => {
    const { store, run } = setup(7);

    await expect(run(true)).resolves.toEqual({
      matched: 7,
      replayed: 0,
      dryRun: true,
    });
    expect(store.replay).not.toHaveBeenCalled();
  });

  it('a dry run reports a count above the maximum without failing', async () => {
    await expect(setup(500, 100).run(true)).resolves.toMatchObject({
      matched: 500,
    });
  });

  it('resets the matching events, due now, limited to the maximum', async () => {
    const { store, run } = setup(7);

    await expect(run(false)).resolves.toEqual({
      matched: 7,
      replayed: 7,
      dryRun: false,
    });
    expect(store.replay).toHaveBeenCalledWith({ filter, at: NOW, limit: 100 });
  });

  it('refuses more matches than the maximum', async () => {
    const { store, run } = setup(101, 100);

    const error = await run(false).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ReplayTooLargeError);
    expect(error).toMatchObject({
      code: 'REPLAY_TOO_LARGE',
      details: { matched: 101, maxEvents: 100 },
    });
    expect(store.replay).not.toHaveBeenCalled();
  });
});
