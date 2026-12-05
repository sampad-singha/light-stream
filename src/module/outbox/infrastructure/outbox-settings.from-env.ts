import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../config/env.schema.js';
import type { OutboxSettings } from '../application/outbox-settings.js';

export function outboxSettingsFromEnv(
  config: ConfigService<Env, true>,
): OutboxSettings {
  const get = <K extends keyof Env>(key: K): Env[K] =>
    config.get(key, { infer: true });
  return {
    dispatcherEnabled: get('WEBHOOK_DISPATCHER_ENABLED'),
    batchSize: get('WEBHOOK_BATCH_SIZE'),
    concurrency: get('WEBHOOK_CONCURRENCY'),
    leaseMs: get('WEBHOOK_LEASE'),
    requestTimeoutMs: get('WEBHOOK_REQUEST_TIMEOUT'),
    poll: {
      busyMs: get('WEBHOOK_POLL_BUSY_INTERVAL'),
      idleMinMs: get('WEBHOOK_POLL_IDLE_MIN'),
      idleMaxMs: get('WEBHOOK_POLL_IDLE_MAX'),
    },
    retry: {
      scheduleMs: get('WEBHOOK_RETRY_SCHEDULE'),
      jitter: get('WEBHOOK_RETRY_JITTER'),
      windowMs: get('WEBHOOK_RETRY_WINDOW'),
    },
    misconfiguredAlertAfter: get('WEBHOOK_MISCONFIGURED_ALERT_AFTER'),
    replayMaxEvents: get('WEBHOOK_REPLAY_MAX_EVENTS'),
    retention: {
      sentMs: get('OUTBOX_SENT_RETENTION'),
      deadMs: get('OUTBOX_DEAD_RETENTION'),
    },
  };
}
