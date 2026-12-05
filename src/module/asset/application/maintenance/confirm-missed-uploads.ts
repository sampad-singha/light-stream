import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { DomainError } from '../../../../common/errors/domain-error.js';
import { StoragePort } from '../../../../common/storage/storage.port.js';
import { UploadSessionRepository } from '../ports/upload-session.repository.js';
import { ConfirmUpload } from '../uploads/confirm-upload.js';
import { UploadSettings } from '../uploads/upload-settings.js';
import { AssetMaintenanceSettings } from './maintenance-settings.js';

export interface MissedUploadsReport {
  checked: number;
  confirmed: string[];
}

/**
 * Missed single-PUT uploads (ADR 025): the object is in storage but neither Main's complete
 * call nor an object event confirmed it. Only open single-PUT sessions older than 10 min (so
 * Main's own call goes first) and younger than their TTL; the object is HEADed, and when it
 * is there, `ConfirmUpload` does what the complete call would (the same checks). Multipart
 * uploads are never completed here: nobody called complete, so they expire.
 */
@Injectable()
export class ConfirmMissedUploads {
  private readonly logger = new Logger(ConfirmMissedUploads.name);

  constructor(
    private readonly sessions: UploadSessionRepository,
    private readonly storage: StoragePort,
    private readonly confirm: ConfirmUpload,
    private readonly uploads: UploadSettings,
    private readonly settings: AssetMaintenanceSettings,
    private readonly clock: Clock,
  ) {}

  async execute(): Promise<MissedUploadsReport> {
    const now = this.clock.now().getTime();
    const candidates = await this.sessions.listOpenSingleCreatedBetween({
      createdAfter: new Date(now - this.uploads.sessionTtlSeconds * 1000),
      createdBefore: new Date(now - this.settings.missedUploads.minAgeMs),
      limit: this.settings.missedUploads.maxPerRun,
    });
    const confirmed: string[] = [];
    for (const session of candidates) {
      if (!(await this.storage.headObject(session.original))) continue;
      try {
        await this.confirm.execute(session.id);
        confirmed.push(session.id);
        this.logger.warn(
          `Upload ${session.id} (asset ${session.assetId}) was in storage but never confirmed; confirmed it`,
        );
      } catch (error) {
        // The file doesn't match (size): the session stays open and expires.
        if (!(error instanceof DomainError)) throw error;
        this.logger.warn(
          `Upload ${session.id} is in storage but can't be confirmed (${error.code}); it will expire`,
        );
      }
    }
    return { checked: candidates.length, confirmed };
  }
}
