import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import {
  ObjectEventSource,
  ObjectEventSourceError,
  type ObjectEvent,
  type ReceivedMessage,
} from '../../common/object-events/object-event-source.port.js';
import type { Env } from '../../config/env.schema.js';

/** Per request to the Cloudflare API. */
const REQUEST_TIMEOUT_MS = 10_000;

/** R2 actions that make an object exist (event type `object-create`). */
const CREATED_ACTIONS = new Set([
  'PutObject',
  'CopyObject',
  'CompleteMultipartUpload',
]);

/** `POST …/messages/pull` → `result` (developers.cloudflare.com/queues/configuration/pull-consumers). */
const pullResultSchema = z.object({
  messages: z.array(
    z.object({
      id: z.string().min(1),
      lease_id: z.string().min(1),
      body: z.string(),
      attempts: z.number().int().nonnegative(),
      metadata: z.record(z.string(), z.unknown()).nullish(),
    }),
  ),
});

/** The body R2 sends for an event notification (developers.cloudflare.com/r2/buckets/event-notifications). */
const r2EventSchema = z.object({
  action: z.string().min(1),
  bucket: z.string().min(1),
  object: z.object({
    key: z.string().min(1),
    size: z.number().int().nonnegative().optional(),
    eTag: z.string().optional(),
  }),
  eventTime: z.string().optional(),
});

type PulledMessage = z.infer<typeof pullResultSchema>['messages'][number];

/**
 * `OBJECT_EVENTS_SOURCE=cloudflare-queue`: R2 event notifications, read from a Cloudflare
 * Queue through its HTTP pull API.
 *
 * - `receive` pulls a batch (`batch_size`, `visibility_timeout_ms`); each message is leased
 *   to this worker until acknowledged.
 * - `acknowledge` acks by lease id. A message never acknowledged comes back after the
 *   visibility timeout; the queue's own `max_retries` then sends it to the dead-letter queue.
 * - Any HTTP or API failure is an `ObjectEventSourceError` (transient).
 */
@Injectable()
export class CloudflareQueueObjectEventSource extends ObjectEventSource {
  readonly name = 'cloudflare-queue';
  private readonly baseUrl: string;
  private readonly visibilityTimeoutMs: number;

  constructor(private readonly config: ConfigService<Env, true>) {
    super();
    this.baseUrl = config
      .get('CLOUDFLARE_API_BASE_URL', { infer: true })
      .replace(/\/+$/, '');
    this.visibilityTimeoutMs =
      config.get('OBJECT_EVENTS_VISIBILITY_TIMEOUT_SECONDS', { infer: true }) *
      1000;
  }

  async receive(maxMessages: number): Promise<ReceivedMessage[]> {
    const result = pullResultSchema.safeParse(
      await this.post('messages/pull', {
        batch_size: maxMessages,
        visibility_timeout_ms: this.visibilityTimeoutMs,
      }),
    );
    if (!result.success) {
      throw new ObjectEventSourceError(
        `Cloudflare Queues pull returned an unexpected shape: ${result.error.message}`,
      );
    }
    return result.data.messages.map(toReceivedMessage);
  }

  async acknowledge(receipts: readonly string[]): Promise<void> {
    if (receipts.length === 0) return;
    await this.post('messages/ack', {
      acks: receipts.map((lease_id) => ({ lease_id })),
    });
  }

  private async post(path: string, body: object): Promise<unknown> {
    const account = this.config.get('CLOUDFLARE_ACCOUNT_ID', { infer: true });
    const queue = this.config.get('CLOUDFLARE_QUEUE_ID', { infer: true });
    const token = this.config.get('CLOUDFLARE_API_TOKEN', { infer: true });
    if (!account || !queue || !token) {
      throw new ObjectEventSourceError(
        'CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_QUEUE_ID and CLOUDFLARE_API_TOKEN are not configured',
      );
    }
    const url = `${this.baseUrl}/accounts/${encodeURIComponent(account)}/queues/${encodeURIComponent(queue)}/${path}`;

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new ObjectEventSourceError(
        `Cloudflare Queues ${path} failed: ${(error as Error).message}`,
      );
    }

    const text = await response.text();
    let payload: { success?: unknown; result?: unknown; errors?: unknown };
    try {
      payload = JSON.parse(text) as typeof payload;
    } catch {
      payload = {};
    }
    if (!response.ok || payload.success !== true) {
      throw new ObjectEventSourceError(
        `Cloudflare Queues ${path} answered ${response.status}: ${describeErrors(payload.errors) || text.slice(0, 200)}`,
        response.status,
      );
    }
    return payload.result;
  }
}

function toReceivedMessage(message: PulledMessage): ReceivedMessage {
  const delivery = {
    messageId: message.id,
    receipt: message.lease_id,
    attempts: message.attempts,
  };
  const decoded = decodeBody(
    message.body,
    message.metadata?.['CF-Content-Type'],
  );
  if (decoded === undefined) {
    return { ...delivery, kind: 'malformed', reason: 'body is not JSON' };
  }
  const parsed = r2EventSchema.safeParse(decoded);
  if (!parsed.success) {
    return {
      ...delivery,
      kind: 'malformed',
      reason: `not an R2 event notification: ${parsed.error.issues
        .map((i) => `${i.path.join('.') || '(root)'} ${i.message}`)
        .join('; ')}`,
    };
  }
  return { ...delivery, kind: 'event', event: toObjectEvent(parsed.data) };
}

/**
 * Pull consumers get `json` and `bytes` bodies base64-encoded, and `text` bodies as they
 * are. R2 publishes JSON. A body that isn't valid base64-encoded JSON is also tried as plain
 * JSON, so a raw JSON body still reads.
 */
function decodeBody(body: string, contentType: unknown): unknown {
  const candidates =
    contentType === 'text'
      ? [body]
      : [Buffer.from(body, 'base64').toString('utf8'), body];
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // try the next reading
    }
  }
  return undefined;
}

function toObjectEvent(event: z.infer<typeof r2EventSchema>): ObjectEvent {
  const time = event.eventTime ? Date.parse(event.eventTime) : Number.NaN;
  return {
    type: CREATED_ACTIONS.has(event.action) ? 'object-created' : 'other',
    bucket: event.bucket,
    key: event.object.key,
    sizeBytes: event.object.size ?? null,
    eTag: event.object.eTag ?? null,
    occurredAt: Number.isNaN(time) ? null : new Date(time),
    providerAction: event.action,
  };
}

/** The API's `errors: [{ code, message }]`, as one line. */
function describeErrors(errors: unknown): string {
  if (!Array.isArray(errors)) return '';
  return errors
    .map((e: unknown) => {
      const { code, message } = (e ?? {}) as {
        code?: unknown;
        message?: unknown;
      };
      return [code, message]
        .filter((part) => typeof part === 'string' || typeof part === 'number')
        .join(' ');
    })
    .filter(Boolean)
    .join('; ');
}
