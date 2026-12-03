import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { STEPS, type PipelineStep, type StepCommit } from '../pipeline-step.js';

/**
 * The asset becomes `ready`, with its outbox event (`asset.processing.completed`), in the
 * transaction that checkpoints this step. The runner then marks the job `succeeded`.
 */
@Injectable()
export class FinalizeStep implements PipelineStep {
  readonly name = STEPS.finalizing;

  constructor(private readonly clock: Clock) {}

  async run(): Promise<StepCommit> {
    return (asset) => asset.transitionTo('ready', { at: this.clock.now() });
  }
}
