import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DeliveryTokenSigner } from '../../common/delivery/delivery-token-signer.port.js';
import type { Env } from '../../config/env.schema.js';
import {
  DeliverySigningKey,
  HmacDeliveryTokenSigner,
} from './hmac-delivery-token-signer.js';

/**
 * The `DeliveryTokenSigner` (ADR 023): HMAC v1 tokens with `DELIVERY_SIGNING_KEY_ID` and
 * `DELIVERY_SIGNING_SECRET`. Without them it is disabled. Imported by the api only.
 */
@Global()
@Module({
  providers: [
    {
      provide: DeliverySigningKey,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): DeliverySigningKey => ({
        keyId: config.get('DELIVERY_SIGNING_KEY_ID', { infer: true }),
        secret: config.get('DELIVERY_SIGNING_SECRET', { infer: true }),
      }),
    },
    HmacDeliveryTokenSigner,
    { provide: DeliveryTokenSigner, useExisting: HmacDeliveryTokenSigner },
  ],
  exports: [DeliveryTokenSigner],
})
export class DeliveryTokensModule {}
