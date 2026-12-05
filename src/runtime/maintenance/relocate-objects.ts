import type { StoragePort } from '../../common/storage/storage.port.js';
import type { PrismaService } from '../../lib/database/prisma.service.js';
import { ObjectKeys } from '../../module/asset/domain/object-keys.js';

/** Output kinds that are "the delivered file" (ADR 023 §2). */
const DELIVERED_KINDS = ['document', 'file', 'image_original'] as const;

export interface RelocationReport {
  /** Outputs still at an old key (moved, with `apply`). */
  pending: { assetId: string; from: string; to: string }[];
  moved: number;
}

/**
 * Task 12 moved every delivered file to one fixed key, `outputs/{assetId}/file`, so the edge
 * finds it from the asset id alone. Files published before (`outputs/{id}/file/{name}`,
 * `outputs/{id}/images/original.{ext}`) are moved here: copy in storage, point the output row
 * at the new key, then delete the old object. Re-running is safe: moved rows are skipped, and
 * a copy is repeated only if its row wasn't updated.
 */
export async function relocateDeliveredFiles(input: {
  prisma: PrismaService;
  storage: StoragePort;
  apply: boolean;
  log?: (line: string) => void;
}): Promise<RelocationReport> {
  const log = input.log ?? (() => undefined);
  const rows = await input.prisma.assetOutput.findMany({
    where: { kind: { in: [...DELIVERED_KINDS] } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const report: RelocationReport = { pending: [], moved: 0 };
  for (const row of rows) {
    const to = ObjectKeys.deliveredFile(row.assetId);
    if (row.objectKey === to.key) continue;
    report.pending.push({
      assetId: row.assetId,
      from: row.objectKey,
      to: to.key,
    });
    log(`${row.assetId}: ${row.objectKey} -> ${to.key}`);
    if (!input.apply) continue;

    const metadata = (row.metadata ?? {}) as { contentType?: unknown };
    await input.storage.copyObject({
      from: { bucket: 'outputs', key: row.objectKey },
      to,
      contentType:
        typeof metadata.contentType === 'string'
          ? metadata.contentType
          : 'application/octet-stream',
    });
    await input.prisma.assetOutput.update({
      where: { id: row.id },
      data: { objectKey: to.key },
    });
    await input.storage.deleteObject({ bucket: 'outputs', key: row.objectKey });
    report.moved += 1;
  }
  return report;
}

/** Statuses whose original no job is reading: safe to move. The rest wait for a later run. */
const SETTLED = ['ready', 'failed', 'expired'] as const;

/**
 * Task 13 put originals under their type, `originals/{assetType}/{assetId}/source`, so storage
 * lifecycle rules can treat video originals apart (ADR 024). Originals uploaded before
 * (`originals/{assetId}/source`) are moved here, for settled assets only (no upload or job
 * can be using the old key): copy in storage, point the upload session at the new key, then
 * delete the old object. A session whose object isn't there (expired uploads) just gets the
 * new key. Re-running is safe.
 */
export async function relocateOriginals(input: {
  prisma: PrismaService;
  storage: StoragePort;
  apply: boolean;
  log?: (line: string) => void;
}): Promise<RelocationReport> {
  const log = input.log ?? (() => undefined);
  const sessions = await input.prisma.uploadSession.findMany({
    where: { asset: { status: { in: [...SETTLED] } } },
    select: {
      id: true,
      assetId: true,
      objectKey: true,
      expectedContentType: true,
      asset: { select: { type: true } },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const report: RelocationReport = { pending: [], moved: 0 };
  for (const session of sessions) {
    const to = ObjectKeys.original(session.asset.type, session.assetId);
    if (session.objectKey === to.key) continue;
    report.pending.push({
      assetId: session.assetId,
      from: session.objectKey,
      to: to.key,
    });
    log(`${session.assetId}: ${session.objectKey} -> ${to.key}`);
    if (!input.apply) continue;

    const from = { bucket: 'originals' as const, key: session.objectKey };
    const head = await input.storage.headObject(from);
    if (head) {
      await input.storage.copyObject({
        from,
        to,
        contentType: head.contentType ?? session.expectedContentType,
      });
    }
    await input.prisma.uploadSession.update({
      where: { id: session.id },
      data: { objectKey: to.key },
    });
    if (head) await input.storage.deleteObject(from);
    report.moved += 1;
  }
  return report;
}
