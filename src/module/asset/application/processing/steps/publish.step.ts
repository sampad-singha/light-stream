import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { IdGenerator } from '../../../../../common/id/id-generator.js';
import { StoragePort } from '../../../../../common/storage/storage.port.js';
import type { Asset } from '../../../domain/asset.js';
import type { AssetOutputKind } from '../../../domain/asset-output.js';
import { ObjectKeys } from '../../../domain/object-keys.js';
import { AssetOutputRepository } from '../../ports/asset-output.repository.js';
import {
  STEPS,
  type PipelineStep,
  type StepCommit,
  type StepContext,
} from '../pipeline-step.js';

/**
 * Makes the validated original deliverable (ADR 019). Originals are never served (ADR 012),
 * so the unchanged bytes are copied, inside storage, to `outputs/{assetId}/file`: one fixed
 * key for documents, files and images, which the edge finds from the asset id alone
 * (ADR 023). The copy carries the detected content type, which the edge serves. Copying
 * again on a retry is harmless.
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
    const kind = outputKind(asset);
    const location = ObjectKeys.deliveredFile(asset.id);
    await this.storage.copyObject({
      from: session.original,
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

function outputKind(asset: Asset): AssetOutputKind {
  switch (asset.type) {
    case 'document':
    case 'file':
      return asset.type;
    case 'image':
      return 'image_original';
    case 'video':
      throw new Error(
        'Videos are published as HLS (Tasks 9 and 10), not copied',
      );
  }
}
