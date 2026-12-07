/**
 * Failure scenario (README §12, ADR 022): Main is down. The E2E stack's retry window is
 * 2 min (production: 24 h) and its schedule 2 s … 30 s. Expected: events wait and are
 * delivered once Main is back; past the window they go dead, and an admin replay delivers
 * them. Every delivery is signed and verified.
 */
import { useE2E } from '../support/harness.js';
import { PDF } from '../support/media.js';

const TYPES = [
  'asset.uploaded',
  'asset.processing.started',
  'asset.processing.completed',
];

describe('failure: Main is down', () => {
  const e2e = useE2E();

  const eventIds = (assetId: string) =>
    new Set(e2e.webhooksFor(assetId).map((w) => w.eventId));

  it('delivers the waiting events once Main is back within the retry window', async () => {
    await e2e.main.stop();
    const { assetId } = await e2e.api.upload({
      type: 'document',
      fileName: 'while-down.pdf',
      contentType: 'application/pdf',
      bytes: PDF,
    });
    await e2e.api.waitForStatus(assetId, ['ready']);
    await new Promise((r) => setTimeout(r, 10_000));
    const pending = (await e2e.api.history(assetId)).events;
    expect(pending.map((e) => e.status)).toEqual([
      'pending',
      'pending',
      'pending',
    ]);
    expect(pending.every((e) => e.attempts >= 2)).toBe(true);

    await e2e.main.start();
    for (const type of TYPES) await e2e.waitForWebhook(assetId, type, 60_000);
    expect(eventIds(assetId).size).toBe(3);
    const sent = (await e2e.api.history(assetId)).events;
    expect(sent.map((e) => e.status)).toEqual(['sent', 'sent', 'sent']);
  });

  it('marks events dead after the window, and an admin replay delivers them', async () => {
    await e2e.main.stop();
    const { assetId } = await e2e.api.upload({
      type: 'document',
      fileName: 'down-too-long.pdf',
      contentType: 'application/pdf',
      bytes: PDF,
    });
    await e2e.api.waitForStatus(assetId, ['ready']);

    const deadline = Date.now() + 4 * 60_000;
    for (;;) {
      const events = (await e2e.api.history(assetId)).events;
      if (events.length === 3 && events.every((e) => e.status === 'dead'))
        break;
      if (Date.now() > deadline) {
        throw new Error(`Events not dead: ${JSON.stringify(events)}`);
      }
      await new Promise((r) => setTimeout(r, 2000));
    }

    await e2e.main.start();
    await new Promise((r) => setTimeout(r, 5000));
    expect(eventIds(assetId).size).toBe(0);

    const replay = await e2e.api.expect<{ replayed: number }>(
      200,
      'POST',
      '/admin/events/replay',
      { body: { assetId, status: 'dead' }, scope: 'streaming:admin' },
    );
    expect(replay.replayed).toBe(3);
    for (const type of TYPES) await e2e.waitForWebhook(assetId, type, 60_000);
    expect(eventIds(assetId).size).toBe(3);
  });
});
