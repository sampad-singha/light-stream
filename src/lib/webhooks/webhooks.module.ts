import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventPublisher } from '../../common/events/event-publisher.port.js';
import type { Env } from '../../config/env.schema.js';
import {
  HttpWebhookPublisher,
  WebhookEndpointSettings,
} from './http-webhook-publisher.js';

/**
 * The `EventPublisher`: signed HTTP webhooks to Main (ADR 022). Without `WEBHOOK_URL` it is
 * disabled and the dispatcher doesn't run. Imported by the worker only: the api never
 * sends events.
 */
@Global()
@Module({
  providers: [
    {
      provide: WebhookEndpointSettings,
      inject: [ConfigService],
      useFactory: (
        config: ConfigService<Env, true>,
      ): WebhookEndpointSettings => ({
        url: config.get('WEBHOOK_URL', { infer: true }),
        keyId: config.get('WEBHOOK_SIGNING_KEY_ID', { infer: true }),
        secret: config.get('WEBHOOK_SIGNING_SECRET', { infer: true }),
        timeoutMs: config.get('WEBHOOK_REQUEST_TIMEOUT', { infer: true }),
      }),
    },
    HttpWebhookPublisher,
    { provide: EventPublisher, useExisting: HttpWebhookPublisher },
  ],
  exports: [EventPublisher],
})
export class WebhooksModule {}
