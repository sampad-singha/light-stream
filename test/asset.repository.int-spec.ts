import type { TestingModule } from '@nestjs/testing';
import { ConcurrencyConflictError } from '../src/common/errors/domain-error.js';
import { TransactionRunner } from '../src/common/transaction/transaction-runner.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { AssetRepository } from '../src/module/asset/application/ports/asset.repository.js';
import { Asset } from '../src/module/asset/domain/asset.js';
import { createPersistenceModule, resetDatabase } from './support/database.js';

const T0 = new Date('2026-01-01T00:00:00.000Z');
const T1 = new Date('2026-01-01T00:01:00.000Z');
const T2 = new Date('2026-01-01T00:02:00.000Z');

describe('AssetRepository (Prisma)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let assets: AssetRepository;
  let tx: TransactionRunner;

  beforeAll(async () => {
    moduleRef = await createPersistenceModule();
    prisma = moduleRef.get(PrismaService);
    assets = moduleRef.get(AssetRepository);
    tx = moduleRef.get(TransactionRunner);
  });

  beforeEach(() => resetDatabase(prisma));
  afterAll(() => moduleRef.close());

  const outboxFor = (assetId: string) =>
    prisma.outboxEvent.findMany({
      where: { assetId },
      orderBy: { assetVersion: 'asc' },
    });

  async function createdAsset(id = 'ast_A'): Promise<Asset> {
    const asset = Asset.create({ id, type: 'video', at: T0 });
    await assets.create(asset);
    return asset;
  }

  it('round-trips an asset with no outbox event for creation', async () => {
    await createdAsset();

    const loaded = await assets.findById('ast_A');

    expect(loaded?.toProps()).toEqual({
      id: 'ast_A',
      type: 'video',
      status: 'pending_upload',
      version: 1,
      metadata: {},
      detectedContentType: null,
      errorCode: null,
      profileVersion: null,
      statusChangedAt: T0,
      lastDetachedAt: null,
      createdAt: T0,
      updatedAt: T0,
    });
    expect(loaded?.isNew).toBe(false);
    expect(await outboxFor('ast_A')).toHaveLength(0);
  });

  it('returns null for an unknown id', async () => {
    expect(await assets.findById('ast_missing')).toBeNull();
  });

  it('writes one outbox event per published status change, with the asset version it produced', async () => {
    const asset = await createdAsset();
    asset.transitionTo('uploaded', { at: T1 });
    asset.transitionTo('queued', { at: T2 });

    await assets.save(asset);

    const stored = await prisma.asset.findUniqueOrThrow({
      where: { id: 'ast_A' },
    });
    expect(stored).toMatchObject({
      status: 'queued',
      version: 3,
      updatedAt: T2,
    });
    const events = await outboxFor('ast_A');
    expect(events).toEqual([
      expect.objectContaining({
        eventType: 'asset.uploaded',
        schemaVersion: 1,
        assetVersion: 2,
        status: 'pending',
        occurredAt: T1,
        // Exactly the webhook's `data` (ADR 022 §4); queued is internal: no event.
        payload: { status: 'uploaded', assetType: 'video' },
        correlationId: null,
        attempts: 0,
        nextAttemptAt: T1,
        deliveryStartedAt: T1,
      }),
    ]);
    expect(events.every((e) => /^evt_[0-9A-Z]{26}$/.test(e.id))).toBe(true);
    expect(asset.persistedVersion).toBe(3);
    expect(asset.pendingEvents).toHaveLength(0);
  });

  it('rejects a stale write (optimistic concurrency) and writes none of its events', async () => {
    await createdAsset();
    const first = (await assets.findById('ast_A'))!;
    const second = (await assets.findById('ast_A'))!;

    first.transitionTo('uploaded', { at: T1 });
    await assets.save(first);

    second.transitionTo('expired', { at: T1 });
    await expect(assets.save(second)).rejects.toBeInstanceOf(
      ConcurrencyConflictError,
    );

    const stored = await prisma.asset.findUniqueOrThrow({
      where: { id: 'ast_A' },
    });
    expect(stored).toMatchObject({ status: 'uploaded', version: 2 });
    expect((await outboxFor('ast_A')).map((e) => e.eventType)).toEqual([
      'asset.uploaded',
    ]);
  });

  it('lets exactly one of two concurrent writers win', async () => {
    await createdAsset();
    const a = (await assets.findById('ast_A'))!;
    const b = (await assets.findById('ast_A'))!;
    a.transitionTo('uploaded', { at: T1 });
    b.transitionTo('expired', { at: T1 });

    const results = await Promise.allSettled([assets.save(a), assets.save(b)]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(
      (r) => r.status === 'rejected',
    ) as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConcurrencyConflictError);
    expect(await outboxFor('ast_A')).toHaveLength(1);
  });

  it('rolls back the asset change and its outbox event when the transaction fails', async () => {
    await createdAsset();

    await expect(
      tx.run(async () => {
        const asset = (await assets.findById('ast_A'))!;
        asset.transitionTo('uploaded', { at: T1 });
        await assets.save(asset);
        throw new Error('boom after save');
      }),
    ).rejects.toThrow('boom after save');

    const stored = await prisma.asset.findUniqueOrThrow({
      where: { id: 'ast_A' },
    });
    expect(stored).toMatchObject({ status: 'pending_upload', version: 1 });
    expect(await outboxFor('ast_A')).toHaveLength(0);
  });

  it('commits several aggregates together inside one transaction', async () => {
    await tx.run(async () => {
      await createdAsset('ast_A');
      await createdAsset('ast_B');
    });

    expect(await prisma.asset.count()).toBe(2);
  });

  it('refuses create() for a loaded asset and save() for a new one', async () => {
    const loaded = (await assets.findById((await createdAsset()).id))!;

    await expect(assets.create(loaded)).rejects.toThrow(/already persisted/);
    await expect(
      assets.save(Asset.create({ id: 'ast_N', type: 'file', at: T0 })),
    ).rejects.toThrow(/not persisted/);
  });

  describe('database enums', () => {
    it('reject a status outside the enum', async () => {
      await expect(
        prisma.$executeRaw`
          INSERT INTO assets (id, type, status, version, created_at, updated_at)
          VALUES ('ast_bad', 'video', 'bogus', 1, now(), now())`,
      ).rejects.toThrow(/invalid input value for enum asset_status/);
    });

    it('reject a type outside the enum', async () => {
      await expect(
        prisma.$executeRaw`
          INSERT INTO assets (id, type, status, version, created_at, updated_at)
          VALUES ('ast_bad', 'spreadsheet', 'pending_upload', 1, now(), now())`,
      ).rejects.toThrow(/invalid input value for enum asset_type/);
    });
  });
});
