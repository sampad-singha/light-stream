import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import {
  CheckStalledOutbox,
  OutboxMaintenanceSettings,
  PurgeOutboxEvents,
} from './application/outbox-maintenance.js';
import { OutboxSettings } from './application/outbox-settings.js';
import { OutboxStore } from './application/outbox-store.port.js';
import { ReplayEvents } from './application/replay-events.js';
import { outboxSettingsFromEnv } from './infrastructure/outbox-settings.from-env.js';
import { PrismaOutboxStore } from './infrastructure/prisma-outbox.store.js';

/**
 * The outbox (ADR 022): its store, settings and the admin replay, shared by both runtimes.
 * Events are written by the asset repository, in the transaction of the change they
 * report; `OutboxJobsModule` (worker) sends them, `OutboxHttpModule` (api) replays them.
 */
@Module({
  providers: [
    { provide: OutboxStore, useClass: PrismaOutboxStore },
    {
      provide: OutboxSettings,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        outboxSettingsFromEnv(config),
    },
    ReplayEvents,
    {
      provide: OutboxMaintenanceSettings,
      inject: [ConfigService],
      useFactory: (
        config: ConfigService<Env, true>,
      ): OutboxMaintenanceSettings => ({
        stalledAfterMs: config.get('OUTBOX_STALLED_AFTER', { infer: true }),
        purgeBatchSize: config.get('PURGE_BATCH_SIZE', { infer: true }),
      }),
    },
    CheckStalledOutbox,
    PurgeOutboxEvents,
  ],
  exports: [
    OutboxStore,
    OutboxSettings,
    ReplayEvents,
    CheckStalledOutbox,
    PurgeOutboxEvents,
  ],
})
export class OutboxModule {}
