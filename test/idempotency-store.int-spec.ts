/**
 * `PrismaIdempotencyStore` against `@nestjs/idempotency`'s own store contract (atomic
 * acquire, owner-checked complete/release/extend, expiry, concurrent races), plus retention.
 * Time is a FakeClock, which the store reads through the Clock port.
 */
import { IdempotencyModule } from '@nestjs/idempotency';
import { idempotencyStoreContract } from '@nestjs/idempotency/testing';
import { Test, type TestingModule } from '@nestjs/testing';
import { Clock } from '../src/common/clock/clock.js';
import { CoreModule } from '../src/common/core.module.js';
import { AppConfigModule } from '../src/config/config.module.js';
import { PrismaModule } from '../src/lib/database/prisma.module.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { PurgeExpiredIdempotencyRecords } from '../src/module/reliability/application/purge-expired-idempotency-records.js';
import {
  idempotencyKeyHash,
  PrismaIdempotencyStore,
} from '../src/module/reliability/infrastructure/prisma-idempotency.store.js';
import { ReliabilityModule } from '../src/module/reliability/reliability.module.js';
import { resetDatabase } from './support/database.js';
import { FakeClock } from './support/fake-clock.js';

describe('PrismaIdempotencyStore', () => {
  const clock = new FakeClock();
  let moduleRef: TestingModule;
  let store: PrismaIdempotencyStore;
  let prisma: PrismaService;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        AppConfigModule,
        CoreModule,
        PrismaModule,
        ReliabilityModule,
        IdempotencyModule.forRoot({}),
      ],
      providers: [PrismaIdempotencyStore],
    })
      .overrideProvider(Clock)
      .useValue(clock)
      .compile();
    await moduleRef.init();
    store = moduleRef.get(PrismaIdempotencyStore);
    prisma = moduleRef.get(PrismaService);
  });
  beforeEach(() => resetDatabase(prisma));
  afterAll(() => moduleRef.close());

  describe('store contract (@nestjs/idempotency/testing)', () => {
    const cases = idempotencyStoreContract(() => store, {
      advanceTime: (ms) => clock.advance(ms),
      concurrent: true,
    });

    for (const contractCase of cases) {
      it(contractCase.name, () => contractCase.run());
    }
  });

  describe('retention', () => {
    it('purges expired locks and responses, keeps live ones', async () => {
      await store.acquire('expired-lock', 'owner-1', 'fp', 1_000);
      await store.acquire('expired-response', 'owner-2', 'fp', 1_000);
      await store.complete(
        'expired-response',
        'owner-2',
        { status: 201, headers: {}, body: {} },
        1_500,
      );
      await store.acquire('live-response', 'owner-3', 'fp', 1_000);
      await store.complete(
        'live-response',
        'owner-3',
        { status: 201, headers: {}, body: {} },
        86_400_000,
      );

      clock.advance(2_000);
      const purged = await moduleRef
        .get(PurgeExpiredIdempotencyRecords)
        .execute(1);

      expect(purged).toBe(2);
      const left = await prisma.idempotencyRecord.findMany({
        select: { keyHash: true },
      });
      expect(left).toEqual([{ keyHash: idempotencyKeyHash('live-response') }]);
    });
  });
});
