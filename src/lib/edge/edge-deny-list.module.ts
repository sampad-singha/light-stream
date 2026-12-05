import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EdgeDenyList } from '../../common/edge/edge-deny-list.port.js';
import type { Env } from '../../config/env.schema.js';
import { CloudflareKvEdgeDenyList } from './cloudflare-kv-edge-deny-list.js';
import { NoEdgeDenyList } from './no-edge-deny-list.js';

/**
 * The edge deny list (ADR 023 §10), chosen by `EDGE_DENY_LIST`: `none` (default) or
 * `cloudflare-kv`. Imported by the api now; the worker joins in Task 13 (blocks on deletion).
 */
@Global()
@Module({
  providers: [
    NoEdgeDenyList,
    CloudflareKvEdgeDenyList,
    {
      provide: EdgeDenyList,
      inject: [ConfigService, NoEdgeDenyList, CloudflareKvEdgeDenyList],
      useFactory: (
        config: ConfigService<Env, true>,
        none: NoEdgeDenyList,
        kv: CloudflareKvEdgeDenyList,
      ): EdgeDenyList =>
        config.get('EDGE_DENY_LIST', { infer: true }) === 'cloudflare-kv'
          ? kv
          : none,
    },
  ],
  exports: [EdgeDenyList],
})
export class EdgeDenyListModule {}
