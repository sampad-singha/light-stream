import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { fileReadyData } from '../../../domain/file-ready.js';
import { videoReadyData } from '../../../domain/video-ready.js';
import { AssetOutputRepository } from '../../ports/asset-output.repository.js';
import {
  STEPS,
  type PipelineStep,
  type StepCommit,
  type StepContext,
} from '../pipeline-step.js';

/**
 * The asset becomes `ready`, with its outbox event (`asset.processing.completed`), in the
 * transaction that checkpoints this step; the job is marked `succeeded` after. A video's
 * event carries what Main needs to show it (ADR 021): duration, size, profile version,
 * renditions with their bitrates, and whether there is audio, a poster and a thumbnail
 * strip. A document, file or image's event carries its real content type and size, and an
 * image's its size and variants (ADR 023). Never a storage key or URL. The checkpoint makes it
 * happen once.
 */
@Injectable()
export class FinalizeStep implements PipelineStep {
  readonly name = STEPS.finalizing;

  constructor(
    private readonly outputs: AssetOutputRepository,
    private readonly clock: Clock,
  ) {}

  async run({ asset }: StepContext): Promise<StepCommit> {
    const outputs = await this.outputs.listByAsset(asset.id);
    const data =
      asset.type === 'video'
        ? videoReadyData({
            metadata: asset.metadata,
            profileVersion: asset.profileVersion,
            outputKinds: outputs.map((o) => o.kind),
          })
        : fileReadyData({ type: asset.type, outputs });
    return (fresh) =>
      fresh.transitionTo('ready', { at: this.clock.now(), data: { ...data } });
  }
}
