import type { StoragePort } from '../../src/common/storage/storage.port.js';
import type { PrismaService } from '../../src/lib/database/prisma.service.js';
import { ASSET_TYPES } from '../../src/module/asset/domain/asset-status.js';
import { ObjectKeys } from '../../src/module/asset/domain/object-keys.js';

/** Where an asset's original was uploaded: its upload session's key, as the service reads it. */
export async function originalOf(
  prisma: PrismaService,
  assetId: string,
): Promise<{ bucket: 'originals'; key: string }> {
  const session = await prisma.uploadSession.findUniqueOrThrow({
    where: { assetId },
    select: { objectKey: true },
  });
  return { bucket: 'originals', key: session.objectKey };
}

/** Test cleanup: an asset's originals and multipart uploads, whatever its type. */
export async function deleteOriginals(
  storage: StoragePort,
  assetId: string,
): Promise<void> {
  for (const type of ASSET_TYPES) {
    await storage.abortAllMultipartUploads(ObjectKeys.original(type, assetId));
    await storage.deletePrefix(ObjectKeys.originalsPrefix(type, assetId));
  }
}
