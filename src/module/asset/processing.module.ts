import { Module } from '@nestjs/common';
import { AssetModule } from './asset.module.js';
import { EnqueueProcessing } from './application/processing/enqueue-processing.js';

/**
 * Putting processing jobs on their queues (ADR 018). Usable by both runtimes; needs a
 * `JobQueue` (`JobsModule`, global). Consuming them is `AssetJobsModule`, worker only.
 */
@Module({
  imports: [AssetModule],
  providers: [EnqueueProcessing],
  exports: [EnqueueProcessing],
})
export class ProcessingModule {}
