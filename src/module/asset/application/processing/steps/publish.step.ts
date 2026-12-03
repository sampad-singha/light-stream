import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { IdGenerator } from '../../../../../common/id/id-generator.js';
import {
  StoragePort,
  type ObjectLocation,
} from '../../../../../common/storage/storage.port.js';
import type { Asset } from '../../../domain/asset.js';
import type { AssetOutputKind } from '../../../domain/asset-output.js';
import {
  extensionFor,
  withExtensionFor,
} from '../../../domain/file-extensions.js';
import { ObjectKeys } from '../../../domain/object-keys.js';
import type { UploadSession } from '../../../domain/upload-session.js';
import { AssetOutputRepository } from '../../ports/asset-output.repository.js';
import {
  STEPS,
  type PipelineStep,
  type StepCommit,
  type StepContext,
} from '../pipeline-step.js';

/**
 * Makes the validated original deliverable (ADR 019). Originals are never served (ADR 012),
 * so the unchanged bytes are copied, inside storage, to the outputs:
 * - documents and files: `outputs/{assetId}/file/{name}`, the name's extension following
 *   the real type (a "notes.pdf" that is a DOCX is served as "notes.docx");
 * - images: `outputs/{assetId}/images/original.{ext}`.
 * The copy carries the detected content type. Copying again on a retry is harmless.
 */
@Injectable()
export class PublishStep implements PipelineStep {
  readonly name = STEPS.publishing;

  constructor(
    private readonly storage: StoragePort,
    private readonly outputs: AssetOutputRepository,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  async run({ asset, session }: StepContext): Promise<StepCommit> {
    const contentType = asset.detectedContentType;
    if (!contentType) {
      throw new Error(`Asset ${asset.id} is published before it was validated`);
    }
    const { kind, location } = target(asset, session, contentType);
    await this.storage.copyObject({
      from: ObjectKeys.original(asset.id),
      to: location,
      contentType,
    });
    const facts =
      asset.type === 'image'
        ? { width: asset.metadata.width, height: asset.metadata.height }
        : {};
    return () =>
      this.outputs.addMany([
        {
          id: this.ids.generate('out'),
          assetId: asset.id,
          kind,
          objectKey: location.key,
          profileVersion: null,
          metadata: {
            contentType,
            sizeBytes: session.expectedSizeBytes,
            ...facts,
          },
          createdAt: this.clock.now(),
        },
      ]);
  }
}

function target(
  asset: Asset,
  session: UploadSession,
  contentType: string,
): { kind: AssetOutputKind; location: ObjectLocation } {
  switch (asset.type) {
    case 'document':
    case 'file':
      return {
        kind: asset.type,
        location: ObjectKeys.documentFile(
          asset.id,
          withExtensionFor(session.fileName, contentType),
        ),
      };
    case 'image':
      return {
        kind: 'image_original',
        location: ObjectKeys.imageVariant(
          asset.id,
          'original',
          extensionFor(contentType) ?? 'img',
        ),
      };
    case 'video':
      throw new Error(
        'Videos are published as HLS (Tasks 9 and 10), not copied',
      );
  }
}
