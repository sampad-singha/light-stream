import { Test } from '@nestjs/testing';
import { CoreModule } from '../../src/common/core.module.js';
import { AppConfigModule } from '../../src/config/config.module.js';
import { PrismaModule } from '../../src/lib/database/prisma.module.js';
import { TelemetryModule } from '../../src/lib/telemetry/telemetry.module.js';
import { PrismaService } from '../../src/lib/database/prisma.service.js';
import { AssetModule } from '../../src/module/asset/asset.module.js';
import { ReliabilityModule } from '../../src/module/reliability/reliability.module.js';
import { assertTestDatabaseName } from './test-env.js';

/** The persistence layer only: config, ports, Prisma and the repositories. */
export async function createPersistenceModule() {
  const moduleRef = await Test.createTestingModule({
    imports: [
      AppConfigModule,
      CoreModule,
      PrismaModule,
      TelemetryModule.forRoot('worker'),
      AssetModule,
      ReliabilityModule,
    ],
  }).compile();
  await moduleRef.init();
  return moduleRef;
}

/**
 * Empties every application table. Asks Postgres which database it is connected to and
 * refuses unless it is a `_test` database, whatever the environment says.
 */
export async function resetDatabase(prisma: PrismaService): Promise<void> {
  const [{ db }] = await prisma.$queryRaw<
    { db: string }[]
  >`SELECT current_database() AS db`;
  assertTestDatabaseName(db);

  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length === 0) return;
  const list = tables.map((t) => `"public"."${t.tablename}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE ${list} CASCADE`);
}
