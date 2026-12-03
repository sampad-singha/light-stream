import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { FileTypeDetector } from '../../../../../common/media/file-type-detector.port.js';
import { StoragePort } from '../../../../../common/storage/storage.port.js';
import {
  CorruptFileError,
  FileTooLargeError,
  MacroEnabledDocumentError,
  SizeMismatchError,
  TypeNotAllowedError,
  UnsupportedFileTypeError,
} from '../../../domain/errors.js';
import { ObjectKeys } from '../../../domain/object-keys.js';
import {
  allowsContentType,
  normalizeContentType,
} from '../../../domain/upload-policy.js';
import { PipelineSettings } from '../pipeline-settings.js';
import {
  STEPS,
  type PipelineStep,
  type StepCommit,
  type StepContext,
} from '../pipeline-step.js';
import { StorageByteSource } from '../storage-byte-source.js';

/**
 * Checks the stored bytes, never the declared type or the file name (ADR 019):
 * 1. The size still matches the upload (SIZE_MISMATCH) and the type's limit (FILE_TOO_LARGE).
 * 2. The real type from the bytes: the head, plus a ZIP's central directory. Nothing is
 *    downloaded whole, nothing extracted. Unknown bytes fail with UNSUPPORTED_FILE_TYPE, a
 *    damaged container with CORRUPT_FILE, an Office file with macros with
 *    MACRO_ENABLED_DOCUMENT.
 * 3. The real type must be allowed for the asset type (TYPE_NOT_ALLOWED), whatever was
 *    declared. A different but allowed type passes; it becomes `detectedContentType`.
 *
 * Every failure here is permanent: the job fails on its first attempt.
 */
@Injectable()
export class ValidationStep implements PipelineStep {
  readonly name = STEPS.validation;
  private readonly logger = new Logger(ValidationStep.name);

  constructor(
    private readonly storage: StoragePort,
    private readonly detector: FileTypeDetector,
    private readonly settings: PipelineSettings,
    private readonly clock: Clock,
  ) {}

  async run({ asset, session }: StepContext): Promise<StepCommit> {
    const original = ObjectKeys.original(asset.id);
    const head = await this.storage.headObject(original);
    if (!head) {
      // Storage is the one to blame, not the file: transient, so it is retried.
      throw new Error(
        `Asset ${asset.id}: its original is missing from storage`,
      );
    }
    if (head.sizeBytes !== session.expectedSizeBytes) {
      throw new SizeMismatchError(
        asset.id,
        session.expectedSizeBytes,
        head.sizeBytes,
      );
    }
    const policy = this.settings.policies[asset.type];
    if (head.sizeBytes > policy.maxSizeBytes) {
      throw new FileTooLargeError(
        asset.id,
        head.sizeBytes,
        policy.maxSizeBytes,
      );
    }

    const source = new StorageByteSource(
      this.storage,
      original,
      head.sizeBytes,
    );
    const detection = await this.detector.detect(source, {
      declaredContentType: session.expectedContentType,
    });
    if (detection.status === 'corrupt') {
      throw new CorruptFileError(asset.id, detection.reason);
    }
    if (detection.status === 'unknown') {
      throw new UnsupportedFileTypeError(asset.id);
    }
    if (detection.macroEnabled) throw new MacroEnabledDocumentError(asset.id);
    if (!allowsContentType(policy, detection.mime)) {
      throw new TypeNotAllowedError(
        asset.id,
        asset.type,
        detection.mime,
        policy.allowedContentTypes,
      );
    }

    const declared = normalizeContentType(session.expectedContentType);
    if (declared !== detection.mime) {
      this.logger.log(
        `Asset ${asset.id} was declared ${declared} but is ${detection.mime}; using ${detection.mime}`,
      );
    }
    this.logger.debug(
      `Asset ${asset.id}: ${detection.mime}, read ${source.bytesRead} of ${head.sizeBytes} bytes`,
    );
    return (fresh) => {
      const now = this.clock.now();
      fresh.recordDetectedContentType(detection.mime, now);
      fresh.recordMetadata({ sizeBytes: head.sizeBytes }, now);
    };
  }
}
