import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { DeadLetterQueue } from '../../common/object-events/dead-letter-queue.port.js';
import type { Env } from '../../config/env.schema.js';

const REQUEST_TIMEOUT_MS = 2_500;

const metricsResponseSchema = z.object({
  success: z.literal(true),
  result: z.object({ backlog_count: z.number().int().min(0) }),
});

/**
 * The DLQ's depth from Cloudflare's queue metrics API
 * (`GET /accounts/{account}/queues/{queue}/metrics`, `backlog_count`). Needs
 * `CLOUDFLARE_DLQ_QUEUE_ID` and a token with Queues read. Unset: not configured.
 */
@Injectable()
export class CloudflareDeadLetterQueue extends DeadLetterQueue {
  readonly configured: boolean;

  constructor(private readonly config: ConfigService<Env, true>) {
    super();
    this.configured =
      config.get('CLOUDFLARE_DLQ_QUEUE_ID', { infer: true }) !== undefined;
  }

  async depth(): Promise<number> {
    const base = this.config
      .get('CLOUDFLARE_API_BASE_URL', { infer: true })
      .replace(/\/+$/, '');
    const account = this.config.get('CLOUDFLARE_ACCOUNT_ID', { infer: true });
    const queue = this.config.get('CLOUDFLARE_DLQ_QUEUE_ID', { infer: true });
    const token = this.config.get('CLOUDFLARE_API_TOKEN', { infer: true });
    if (!account || !queue || !token) {
      throw new Error(
        'CLOUDFLARE_DLQ_QUEUE_ID needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN',
      );
    }
    const response = await fetch(
      `${base}/accounts/${encodeURIComponent(account)}/queues/${encodeURIComponent(queue)}/metrics`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    const parsed = metricsResponseSchema.safeParse(
      await response.json().catch(() => null),
    );
    if (!response.ok || !parsed.success) {
      throw new Error(
        `Cloudflare queue metrics answered ${response.status} with an unexpected body`,
      );
    }
    return parsed.data.result.backlog_count;
  }
}
