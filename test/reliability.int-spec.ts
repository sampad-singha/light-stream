import type { TestingModule } from '@nestjs/testing';
import { TransactionRunner } from '../src/common/transaction/transaction-runner.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { InboxRepository } from '../src/module/reliability/application/ports/inbox.repository.js';
import { PurgeExpiredInboxMessages } from '../src/module/reliability/application/purge-expired-inbox-messages.js';
import { createPersistenceModule, resetDatabase } from './support/database.js';

const T0 = new Date('2026-01-01T00:00:00.000Z');
const T1 = new Date('2026-01-02T00:00:00.000Z');
const MESSAGE = { source: 'r2-queue', messageId: 'msg-1' };

describe('InboxRepository (Prisma)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let inbox: InboxRepository;
  let tx: TransactionRunner;

  beforeAll(async () => {
    moduleRef = await createPersistenceModule();
    prisma = moduleRef.get(PrismaService);
    inbox = moduleRef.get(InboxRepository);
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

    it('says whether a message was processed', async () => {
      expect(await inbox.wasProcessed(MESSAGE)).toBe(false);
      await inbox.recordIfNew(MESSAGE, T0);
      expect(await inbox.wasProcessed(MESSAGE)).toBe(false);

      await inbox.markProcessed(MESSAGE, T1);

      expect(await inbox.wasProcessed(MESSAGE)).toBe(true);
    });
  });

  describe('PurgeExpiredInboxMessages', () => {
    it('deletes messages received longer ago than INBOX_RETENTION_DAYS (7), in batches', async () => {
      const day = 24 * 60 * 60 * 1000;
      const now = Date.now();
      const at = (daysAgo: number) => new Date(now - daysAgo * day);
      for (const [id, daysAgo] of [
        ['old-1', 30],
        ['old-2', 8],
        ['old-3', 7.1],
        ['recent', 6.9],
        ['today', 0],
      ] as const) {
        await inbox.recordIfNew({ source: 'q', messageId: id }, at(daysAgo));
      }

      const deleted = await moduleRef.get(PurgeExpiredInboxMessages).execute(2);

      expect(deleted).toBe(3);
      const left = await prisma.inboxMessage.findMany({
        orderBy: { messageId: 'asc' },
      });
      expect(left.map((m) => m.messageId)).toEqual(['recent', 'today']);
    });
  });
});
