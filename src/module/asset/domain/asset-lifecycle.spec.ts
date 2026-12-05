import { isCollectable } from './asset-lifecycle.js';

const DAY = 86_400_000;
const now = new Date('2026-12-20T00:00:00.000Z');
const settledBefore = new Date(now.getTime() - 7 * DAY);
const daysAgo = (d: number) => new Date(now.getTime() - d * DAY);
const base = {
  status: 'ready' as const,
  statusChangedAt: daysAgo(10),
  lastDetachedAt: null,
  referenceCount: 0,
  settledBefore,
};

describe('isCollectable', () => {
  it('collects an unattached ready or failed asset older than the GC age', () => {
    expect(isCollectable(base)).toBe(true);
    expect(isCollectable({ ...base, status: 'failed' })).toBe(true);
  });

  it('waits the GC age from the later of the status change and the last detach', () => {
    expect(isCollectable({ ...base, statusChangedAt: daysAgo(6) })).toBe(false);
    expect(isCollectable({ ...base, lastDetachedAt: daysAgo(3) })).toBe(false);
    expect(isCollectable({ ...base, lastDetachedAt: daysAgo(8) })).toBe(true);
  });

  it('never collects an attached asset', () => {
    expect(isCollectable({ ...base, referenceCount: 1 })).toBe(false);
    expect(
      isCollectable({ ...base, status: 'expired', referenceCount: 1 }),
    ).toBe(false);
  });

  it('collects an expired asset at once', () => {
    expect(
      isCollectable({
        ...base,
        status: 'expired',
        statusChangedAt: daysAgo(0),
      }),
    ).toBe(true);
  });

  it.each([
    'pending_upload',
    'uploaded',
    'queued',
    'processing',
    'deleting',
    'deleted',
  ] as const)('leaves a %s asset alone', (status) => {
    expect(isCollectable({ ...base, status })).toBe(false);
  });
});
