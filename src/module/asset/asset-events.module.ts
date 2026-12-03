import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { ReliabilityModule } from '../reliability/reliability.module.js';
import { AssetModule } from './asset.module.js';
import { HandleObjectEvent } from './application/uploads/handle-object-event.js';
import {
  ObjectEventConsumer,
  ObjectEventConsumerSettings,
} from './interfaces/events/object-event.consumer.js';
import { UploadModule } from './upload.module.js';

/**
 * The storage object-event consumer (ADR 017). Imported by `WorkerModule` only, the way
 * `AssetHttpModule` is imported by `ApiModule` only. Needs an `ObjectEventSource`
 * (`ObjectEventsModule`, global).
 */
@Module({
  imports: [AssetModule, UploadModule, ReliabilityModule],
  providers: [
    HandleObjectEvent,
    ObjectEventConsumer,
    {
      provide: ObjectEventConsumerSettings,
      inject: [ConfigService],
      useFactory: (
        config: ConfigService<Env, true>,
      ): ObjectEventConsumerSettings => ({
        enabled:
          config.get('OBJECT_EVENTS_SOURCE', { infer: true }) !== 'none' &&
          config.get('OBJECT_EVENTS_CONSUMER_ENABLED', { infer: true }),
        batchSize: config.get('OBJECT_EVENTS_BATCH_SIZE', { infer: true }),
        pollIntervalMs: config.get('OBJECT_EVENTS_POLL_INTERVAL_MS', {
          infer: true,
        }),
      }),
    },
  ],
  exports: [HandleObjectEvent, ObjectEventConsumer],
})
export class AssetEventsModule {}
