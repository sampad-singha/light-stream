import type { UploadSession } from '../../domain/upload-session.js';

export abstract class UploadSessionRepository {
  abstract findById(id: string): Promise<UploadSession | null>;
  abstract findByAssetId(assetId: string): Promise<UploadSession | null>;
  abstract findByObjectKey(objectKey: string): Promise<UploadSession | null>;
  abstract create(session: UploadSession): Promise<void>;
  abstract save(session: UploadSession): Promise<void>;
}
