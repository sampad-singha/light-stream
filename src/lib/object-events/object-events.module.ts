import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ObjectEventSource } from '../../common/object-events/object-event-source.port.js';
import type { Env } from '../../config/env.schema.js';
import { CloudflareQueueObjectEventSource } from './cloudflare-queue-object-event-source.js';
import { NoObjectEventSource } from './no-object-event-source.js';

/**
 * Storage object events (ADR 017). The adapter is chosen by `OBJECT_EVENTS_SOURCE`:
 * `none` (default) or `cloudflare-queue`. Tests swap in an in-memory fake. Imported by the
 * worker only: the consumer never runs in the api.
 */
@Global()
@Module({
  providers: [
    NoObjectEventSource,
    CloudflareQueueObjectEventSource,
    {
      provide: ObjectEventSource,
      inject: [
        ConfigService,
        NoObjectEventSource,
        CloudflareQueueObjectEventSource,
      ],
      useFactory: (
        config: ConfigService<Env, true>,
        none: NoObjectEventSource,
        cloudflare: CloudflareQueueObjectEventSource,
      ): ObjectEventSource =>
        config.get('OBJECT_EVENTS_SOURCE', { infer: true }) ===
        'cloudflare-queue'
          ? cloudflare
          : none,
    },
  ],
  exports: [ObjectEventSource],
})
export class ObjectEventsModule {}
