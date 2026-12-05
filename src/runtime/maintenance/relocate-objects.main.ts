/**
 * One-off moves to the current key layout (README §11). Dry run by default; `--apply` moves.
 *
 * - delivered files published before Task 12 → `outputs/{assetId}/file` (ADR 023 §2)
 * - originals uploaded before Task 13 → `originals/{assetType}/{assetId}/source` (ADR 024)
 *
 *   npm run storage:relocate              # list what would move
 *   npm run storage:relocate -- --apply   # move it
 *
 * Run per environment after deploying; again later for assets that were busy the first time.
 */
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { CoreModule } from '../../common/core.module.js';
import { StoragePort } from '../../common/storage/storage.port.js';
import { AppConfigModule } from '../../config/config.module.js';
import { PrismaModule } from '../../lib/database/prisma.module.js';
import { PrismaService } from '../../lib/database/prisma.service.js';
import { StorageModule } from '../../lib/storage/storage.module.js';
import {
  relocateDeliveredFiles,
  relocateOriginals,
} from './relocate-objects.js';

@Module({ imports: [AppConfigModule, CoreModule, PrismaModule, StorageModule] })
class RelocationModule {}

const apply = process.argv.includes('--apply');
const app = await NestFactory.createApplicationContext(RelocationModule, {
  logger: ['error', 'warn'],
});
try {
  const options = {
    prisma: app.get(PrismaService),
    storage: app.get(StoragePort),
    apply,
    log: (line: string) => console.log(line),
  };
  for (const [what, relocate] of [
    ['delivered file(s)', relocateDeliveredFiles],
    ['original(s)', relocateOriginals],
  ] as const) {
    const report = await relocate(options);
    console.log(
      apply
        ? `Moved ${report.moved} ${what}.`
        : `${report.pending.length} ${what} to move. Run again with --apply to move them.`,
    );
  }
} finally {
  await app.close();
}
