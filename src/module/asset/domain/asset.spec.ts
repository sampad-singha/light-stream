import { Asset } from './asset.js';
import {
  ASSET_STATUSES,
  canTransition,
  type AssetStatus,
} from './asset-status.js';
import {
  InvalidStateTransitionError,
  MissingErrorCodeError,
} from './errors.js';

// Written out independently of the implementation's table: README §6.
const ALLOWED: ReadonlyArray<[AssetStatus, AssetStatus]> = [
  ['pending_upload', 'uploaded'],
  ['pending_upload', 'expired'],
  ['uploaded', 'queued'],
  ['queued', 'processing'],
  ['processing', 'ready'],
  ['processing', 'failed'],
  ['ready', 'deleting'],
  ['failed', 'queued'],
  ['failed', 'deleting'],
  ['deleting', 'deleted'],
];
const isAllowed = (from: AssetStatus, to: AssetStatus) =>
  ALLOWED.some(([f, t]) => f === from && t === to);

const ALL_PAIRS = ASSET_STATUSES.flatMap((from) =>
  ASSET_STATUSES.map((to) => [from, to] as [AssetStatus, AssetStatus]),
);
const AT = new Date('2026-01-01T00:00:00Z');
const LATER = new Date('2026-01-01T00:05:00Z');

/** An asset restored in the given status, as if loaded from the database. */
function assetIn(status: AssetStatus, version = 5): Asset {
  return Asset.restore({
    id: 'ast_1',
    type: 'video',
    status,
    version,
    metadata: {},
    detectedContentType: null,
    errorCode: status === 'failed' ? 'PREVIOUS_ERROR' : null,
    attached: false,
    profileVersion: null,
    createdAt: AT,
    updatedAt: AT,
  });
}

describe('asset state machine', () => {
  it.each(ALL_PAIRS.filter(([f, t]) => isAllowed(f, t)))(
    'allows %s → %s',
    (from, to) => {
      expect(canTransition(from, to)).toBe(true);

      const asset = assetIn(from);
      asset.transitionTo(to, { at: LATER, errorCode: 'SOME_ERROR' });

      expect(asset.status).toBe(to);
      expect(asset.version).toBe(6);
    },
  );

  it.each(ALL_PAIRS.filter(([f, t]) => !isAllowed(f, t)))(
    'rejects %s → %s',
    (from, to) => {
      expect(canTransition(from, to)).toBe(false);

      const asset = assetIn(from);

      expect(() =>
        asset.transitionTo(to, { at: LATER, errorCode: 'X' }),
      ).toThrow(InvalidStateTransitionError);
      // A rejected transition changes nothing and records nothing.
      expect(asset.status).toBe(from);
      expect(asset.version).toBe(5);
      expect(asset.pendingEvents).toHaveLength(0);
    },
  );
});

describe('Asset', () => {
  it('is created pending_upload at version 1, unsaved, with no event', () => {
    const asset = Asset.create({ id: 'ast_1', type: 'document', at: AT });

    expect(asset.status).toBe('pending_upload');
    expect(asset.version).toBe(1);
    expect(asset.isNew).toBe(true);
    expect(asset.attached).toBe(false);
    expect(asset.pendingEvents).toHaveLength(0);
  });

  it('records one event per change, carrying the version that change produced', () => {
    const asset = assetIn('pending_upload', 1);

    asset.transitionTo('uploaded', { at: AT });
    asset.transitionTo('queued', { at: LATER });

    expect(asset.pendingEvents).toEqual([
      expect.objectContaining({
        eventType: 'asset.uploaded',
        assetVersion: 2,
        from: 'pending_upload',
        to: 'uploaded',
        occurredAt: AT,
      }),
      expect.objectContaining({
        eventType: 'asset.queued',
        assetVersion: 3,
        from: 'uploaded',
        to: 'queued',
        occurredAt: LATER,
      }),
    ]);
    expect(asset.updatedAt).toEqual(LATER);
    expect(asset.persistedVersion).toBe(1);
  });

  it('requires an errorCode to fail, and keeps it', () => {
    const asset = assetIn('processing');

    expect(() => asset.transitionTo('failed', { at: LATER })).toThrow(
      MissingErrorCodeError,
    );
    expect(asset.status).toBe('processing');

    asset.transitionTo('failed', {
      at: LATER,
      errorCode: 'UNSUPPORTED_FILE_TYPE',
    });
    expect(asset.errorCode).toBe('UNSUPPORTED_FILE_TYPE');
    expect(asset.pendingEvents[0]).toMatchObject({
      eventType: 'asset.processing.failed',
      errorCode: 'UNSUPPORTED_FILE_TYPE',
    });
  });

  it('clears the errorCode on an admin retry (failed → queued)', () => {
    const asset = assetIn('failed');

    asset.transitionTo('queued', { at: LATER });

    expect(asset.errorCode).toBeNull();
  });

  it('never accepts an errorCode outside of failed', () => {
    const asset = assetIn('processing');

    asset.transitionTo('ready', { at: LATER, errorCode: 'IGNORED' });

    expect(asset.errorCode).toBeNull();
  });

  it('markPersisted moves persistedVersion forward and clears events', () => {
    const asset = assetIn('queued');
    asset.transitionTo('processing', { at: LATER });

    asset.markPersisted();

    expect(asset.persistedVersion).toBe(6);
    expect(asset.pendingEvents).toHaveLength(0);
  });
});

describe('asset processing facts', () => {
  it('records the detected type and metadata without a version bump or an event', () => {
    const asset = assetIn('processing');

    asset.recordDetectedContentType('image/png', LATER);
    asset.recordMetadata({ sizeBytes: 10, width: 1 }, LATER);
    asset.recordMetadata({ width: 2, height: 3 }, LATER);

    expect(asset.detectedContentType).toBe('image/png');
    expect(asset.metadata).toEqual({ sizeBytes: 10, width: 2, height: 3 });
    expect(asset.version).toBe(5);
    expect(asset.pendingEvents).toEqual([]);
    expect(asset.updatedAt).toEqual(LATER);
  });
});
