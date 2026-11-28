import type { TestingModule } from '@nestjs/testing';
import { TransactionRunner } from '../src/common/transaction/transaction-runner.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { IdempotencyRepository } from '../src/module/reliability/application/ports/idempotency.repository.js';
import { InboxRepository } from '../src/module/reliability/application/ports/inbox.repository.js';
import { createPersistenceModule, resetDatabase } from './support/database.js';

const T0 = new Date('2026-01-01T00:00:00.000Z');
const T1 = new Date('2026-01-02T00:00:00.000Z');
const MESSAGE = { source: 'r2-queue', messageId: 'msg-1' };

describe('Inbox and idempotency repositories (Prisma)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let inbox: InboxRepository;
  let idempotency: IdempotencyRepository;
  let tx: TransactionRunner;

  beforeAll(async () => {
    moduleRef = await createPersistenceModule();
    prisma = moduleRef.get(PrismaService);
    inbox = moduleRef.get(InboxRepository);
    idempotency = moduleRef.get(IdempotencyRepository);
    tx = moduleRef.get(TransactionRunner);
  });

  beforeEach(() => resetDatabase(prisma));
  afterAll(() => moduleRef.close());

  describe('InboxRepository', () => {
    it('records a message once and reports duplicates', async () => {
      expect(await inbox.recordIfNew(MESSAGE, T0)).toBe(true);
      expect(await inbox.recordIfNew(MESSAGE, T1)).toBe(false);
      expect(
        await inbox.recordIfNew({ ...MESSAGE, source: 'reconciler' }, T0),
      ).toBe(true);
    });

    it('lets exactly one of many concurrent deliveries through', async () => {
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          tx.run(() => inbox.recordIfNew(MESSAGE, T0)),
        ),
      );

      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it('forgets the message when its transaction rolls back, so a redelivery is processed', async () => {
      await expect(
        tx.run(async () => {
          await inbox.recordIfNew(MESSAGE, T0);
          throw new Error('crash before commit');
        }),
      ).rejects.toThrow();

      expect(await inbox.recordIfNew(MESSAGE, T1)).toBe(true);
    });

    it('marks a message processed', async () => {
      await inbox.recordIfNew(MESSAGE, T0);

      await inbox.markProcessed(MESSAGE, T1);

      const row = await prisma.inboxMessage.findUniqueOrThrow({
        where: { source_messageId: MESSAGE },
      });
      expect(row.processedAt).toEqual(T1);
    });
  });

  describe('IdempotencyRepository', () => {
    const claim = (requestHash = 'hash-1') =>
      idempotency.claim({
        scope: 'POST /internal/v1/uploads',
        key: 'key-1',
        requestHash,
        at: T0,
        expiresAt: T1,
      });

    it('claims a new key, then returns the existing record to later callers', async () => {
      expect(await claim()).toEqual({ claimed: true });

      const second = await claim('hash-2');

      expect(second).toMatchObject({
        claimed: false,
        existing: {
          state: 'in_progress',
          requestHash: 'hash-1',
          responseStatus: null,
        },
      });
    });

    it('stores the response on completion', async () => {
      await claim();

      await idempotency.complete('POST /internal/v1/uploads', 'key-1', {
        status: 201,
        body: { assetId: 'ast_1' },
      });

      expect(
        await idempotency.find('POST /internal/v1/uploads', 'key-1'),
      ).toMatchObject({
        state: 'completed',
        responseStatus: 201,
        responseBody: { assetId: 'ast_1' },
        expiresAt: T1,
      });
    });

    it('lets exactly one of many concurrent claims win', async () => {
      const results = await Promise.all(
        Array.from({ length: 8 }, () => claim()),
      );

      expect(results.filter((r) => r.claimed)).toHaveLength(1);
    });

    it('scopes keys, so the same key on another operation is independent', async () => {
      await claim();

      const other = await idempotency.claim({
        scope: 'POST /internal/v1/assets/ast_1/attach',
        key: 'key-1',
        requestHash: 'hash-1',
        at: T0,
        expiresAt: T1,
      });

      expect(other).toEqual({ claimed: true });
    });
  });
});
