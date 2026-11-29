import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import type {
  PresignedPart,
  PresignedRequest,
} from '../../../../common/storage/storage.port.js';
import {
  InvalidPartNumberError,
  UploadModeMismatchError,
  UploadNotFoundError,
} from '../../domain/errors.js';
import type { UploadSession } from '../../domain/upload-session.js';
import { UploadSessionRepository } from '../ports/upload-session.repository.js';
import { UploadStorage } from './upload-storage.js';

/**
 * Fresh presigned URLs for an open session, on demand: a batch of part URLs (multipart), or
 * a new single PUT. URLs live `UPLOAD_URL_TTL_SECONDS` (1 h) but never past the session, so a
 * long upload never holds an expired URL and never holds one for long.
 */
@Injectable()
export class UploadUrls {
  constructor(
    private readonly sessions: UploadSessionRepository,
    private readonly uploadStorage: UploadStorage,
    private readonly clock: Clock,
  ) {}

  /** Part numbers are deduplicated and sorted; each must be within 1…partCount. */
  async signParts(
    uploadId: string,
    partNumbers: readonly number[],
  ): Promise<PresignedPart[]> {
    const session = await this.openSession(uploadId);
    const plan = session.plan;
    if (plan.mode !== 'multipart') {
      throw new UploadModeMismatchError(uploadId, plan.mode, 'signing parts');
    }
    const wanted = [...new Set(partNumbers)].sort((a, b) => a - b);
    const invalid = wanted.filter(
      (n) => !Number.isInteger(n) || n < 1 || n > plan.partCount,
    );
    if (invalid.length > 0) {
      throw new InvalidPartNumberError(invalid, plan.partCount);
    }
    return this.uploadStorage.presignParts(session, wanted);
  }

  async renewPut(uploadId: string): Promise<PresignedRequest> {
    const session = await this.openSession(uploadId);
    if (session.mode !== 'single') {
      throw new UploadModeMismatchError(
        uploadId,
        session.mode,
        'a single PUT URL',
      );
    }
    return this.uploadStorage.presignPut(session);
  }

  private async openSession(uploadId: string): Promise<UploadSession> {
    const session = await this.sessions.findById(uploadId);
    if (!session) throw new UploadNotFoundError(uploadId);
    session.assertOpenAt(this.clock.now());
    return session;
  }
}
