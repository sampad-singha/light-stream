import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../common/clock/clock.js';
import { IdGenerator } from '../../../../common/id/id-generator.js';
import type { PresignedRequest } from '../../../../common/storage/storage.port.js';
import { TransactionRunner } from '../../../../common/transaction/transaction-runner.js';
import { Asset } from '../../domain/asset.js';
import type { AssetType } from '../../domain/asset-status.js';
import { UploadRequestMismatchError } from '../../domain/errors.js';
import { ObjectKeys } from '../../domain/object-keys.js';
import { planUpload } from '../../domain/upload-plan.js';
import {
  assertUploadAllowed,
  normalizeContentType,
} from '../../domain/upload-policy.js';
import { UploadSession } from '../../domain/upload-session.js';
import { AssetRepository } from '../ports/asset.repository.js';
import {
  DuplicateUploadRequestError,
  UploadSessionRepository,
} from '../ports/upload-session.repository.js';
import { UploadSettings } from './upload-settings.js';
import { UploadStorage } from './upload-storage.js';

export interface CreateUploadCommand {
  /** The authenticated caller (service token `sub`): the key's namespace. */
  createdBy: string;
  idempotencyKey: string;
  assetType: AssetType;
  fileName: string;
  /** Declared by the browser: a hint, checked against policy here and the bytes later. */
  contentType: string;
  /** Declared: a hint, checked against policy here and storage on completion. */
  sizeBytes: number;
}

export type UploadInstructions =
  | { mode: 'single'; put: PresignedRequest }
  | { mode: 'multipart'; partSizeBytes: number; partCount: number };

export interface CreatedUpload {
  assetId: string;
  uploadId: string;
  /** When the session expires; the upload must be completed before then. */
  expiresAt: Date;
  instructions: UploadInstructions;
}

/**
 * Creates an asset (`pending_upload`) and its upload session, and returns direct-to-storage
 * instructions. Safe to retry with the same Idempotency-Key, even after a crash (ADR 016):
 *
 * 1. one transaction creates the asset and the session, which stores the caller's key
 *    under a UNIQUE constraint, so a key can never make a second asset;
 * 2. for multipart, storage then creates the upload and its id is saved on the session;
 * 3. the idempotency layer stores the response.
 *
 * A retry finds the session by its key, finishes step 2 if a crash interrupted it, and
 * answers for the same asset and session.
 */
@Injectable()
export class CreateUpload {
  constructor(
    private readonly assets: AssetRepository,
    private readonly sessions: UploadSessionRepository,
    private readonly transaction: TransactionRunner,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly settings: UploadSettings,
    private readonly uploadStorage: UploadStorage,
  ) {}

  async execute(command: CreateUploadCommand): Promise<CreatedUpload> {
    const request = {
      ...command,
      contentType: normalizeContentType(command.contentType),
    };
    assertUploadAllowed(
      request.assetType,
      this.settings.policies[request.assetType],
      request,
    );

    const existing = await this.sessions.findByIdempotencyKey(
      request.createdBy,
      request.idempotencyKey,
    );
    const { session, created } = existing
      ? { session: existing, created: false }
      : await this.open(request);
    if (!created && !(await this.isSameRequest(session, request))) {
      throw new UploadRequestMismatchError(session.id);
    }
    session.assertOpenAt(this.clock.now());
    return this.respond(session);
  }

  /** Step 1. `created` is false when a concurrent request with the same key won the race. */
  private async open(
    request: CreateUploadCommand,
  ): Promise<{ session: UploadSession; created: boolean }> {
    const now = this.clock.now();
    const asset = Asset.create({
      id: this.ids.generate('ast'),
      type: request.assetType,
      at: now,
    });
    const session = UploadSession.open({
      id: this.ids.generate('upl'),
      assetId: asset.id,
      objectKey: ObjectKeys.original(asset.type, asset.id).key,
      plan: planUpload(request.sizeBytes, this.settings),
      expectedSizeBytes: request.sizeBytes,
      expectedContentType: request.contentType,
      fileName: request.fileName,
      createdBy: request.createdBy,
      idempotencyKey: request.idempotencyKey,
      expiresAt: new Date(
        now.getTime() + this.settings.sessionTtlSeconds * 1000,
      ),
      at: now,
    });

    try {
      await this.transaction.run(async () => {
        await this.assets.create(asset);
        await this.sessions.create(session);
      });
      return { session, created: true };
    } catch (error) {
      if (!(error instanceof DuplicateUploadRequestError)) throw error;
      // A concurrent request with the same key committed first; the database let only one in.
      const winner = await this.sessions.findByIdempotencyKey(
        request.createdBy,
        request.idempotencyKey,
      );
      if (!winner) throw error;
      return { session: winner, created: false };
    }
  }

  /**
   * The idempotency layer rejects a reused key while it holds the request's record (24 h);
   * this covers retries after that, comparing what the session recorded.
   */
  private async isSameRequest(
    session: UploadSession,
    request: CreateUploadCommand,
  ): Promise<boolean> {
    const asset = await this.assets.findById(session.assetId);
    return asset?.type === request.assetType && session.matches(request);
  }

  private async respond(session: UploadSession): Promise<CreatedUpload> {
    const plan = session.plan;
    let instructions: UploadInstructions;
    if (plan.mode === 'single') {
      instructions = {
        mode: 'single',
        put: await this.uploadStorage.presignPut(session),
      };
    } else {
      // Step 2, or its completion on a retry after a crash.
      await this.uploadStorage.ensureMultipartUpload(session);
      instructions = {
        mode: 'multipart',
        partSizeBytes: plan.partSizeBytes,
        partCount: plan.partCount,
      };
    }
    return {
      assetId: session.assetId,
      uploadId: session.id,
      expiresAt: session.expiresAt,
      instructions,
    };
  }
}
