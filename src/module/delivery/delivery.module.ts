import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { AssetModule } from '../asset/asset.module.js';
import { BlockAsset } from './application/block-asset.js';
import { CreateDeliverySession } from './application/create-delivery-session.js';
import { DeliverySettings } from './application/delivery-settings.js';

/**
 * Delivery (ADR 023): fallback sessions and the edge deny list. Needs the
 * `DeliveryTokenSigner` (`DeliveryTokensModule`) and the `EdgeDenyList`
 * (`EdgeDenyListModule`), both global.
 */
@Module({
  imports: [AssetModule],
  providers: [
    {
      provide: DeliverySettings,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): DeliverySettings => {
        const get = <K extends keyof Env>(key: K): Env[K] =>
          config.get(key, { infer: true });
        return {
          baseUrl: get('DELIVERY_BASE_URL'),
          lifetimes: {
            play: {
              extraMs: get('DELIVERY_PLAY_TTL_EXTRA'),
              minMs: get('DELIVERY_PLAY_TTL_MIN'),
              maxMs: get('DELIVERY_PLAY_TTL_MAX'),
            },
            viewMs: get('DELIVERY_VIEW_TTL'),
            downloadMs: get('DELIVERY_DOWNLOAD_TTL'),
          },
          denyListTtlMs: get('EDGE_DENY_LIST_TTL'),
        };
      },
    },
    CreateDeliverySession,
    BlockAsset,
  ],
  exports: [DeliverySettings, CreateDeliverySession, BlockAsset],
})
export class DeliveryModule {}
