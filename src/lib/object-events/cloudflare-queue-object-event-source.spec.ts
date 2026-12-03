/**
 * The Cloudflare Queues adapter against a local fake of the HTTP pull API: the requests it
 * makes, how it reads R2 event notifications, and how it reports failures. Message and
 * response shapes follow developers.cloudflare.com/queues/configuration/pull-consumers and
 * developers.cloudflare.com/r2/buckets/event-notifications.
 */
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConfigService } from '@nestjs/config';
import { ObjectEventSourceError } from '../../common/object-events/object-event-source.port.js';
import type { Env } from '../../config/env.schema.js';
import { CloudflareQueueObjectEventSource } from './cloudflare-queue-object-event-source.js';

interface QueuedMessage {
  id: string;
  body: string;
  contentType: 'json' | 'text' | 'bytes';
  attempts: number;
  leaseId?: string;
}

interface Recorded {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
}

/** A fake of the two Cloudflare endpoints, with leases and redelivery. */
class FakeCloudflareQueue {
  readonly requests: Recorded[] = [];
  readonly messages: QueuedMessage[] = [];
  /** Answers the next request with this status and body instead. */
  failNext: { status: number; body: string } | undefined;
  private leases = 0;

  readonly server: Server = createServer((req, res) => {
    void this.handle(req, res);
  });

  publish(
    id: string,
    body: unknown,
    contentType: QueuedMessage['contentType'] = 'json',
  ) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    this.messages.push({
      id,
      contentType,
      attempts: 0,
      body:
        contentType === 'text' ? text : Buffer.from(text).toString('base64'),
    });
  }

  reset(): void {
    this.requests.length = 0;
    this.messages.length = 0;
    this.failNext = undefined;
    this.leases = 0;
  }

  /** The visibility timeout passes: leased, unacknowledged messages come back. */
  expireLeases(): void {
    for (const m of this.messages) m.leaseId = undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    const body: unknown = raw ? JSON.parse(raw) : undefined;
    this.requests.push({
      method: req.method ?? '',
      path: req.url ?? '',
      authorization: req.headers.authorization,
      body,
    });
    const reply = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    };
    if (this.failNext) {
      const { status, body: failure } = this.failNext;
      this.failNext = undefined;
      return reply(status, failure);
    }
    if (req.url?.endsWith('/messages/pull')) {
      const { batch_size } = body as { batch_size: number };
      const batch = this.messages
        .filter((m) => !m.leaseId)
        .slice(0, batch_size);
      for (const m of batch) {
        m.attempts += 1;
        m.leaseId = `lease-${++this.leases}`;
      }
      return reply(200, {
        success: true,
        errors: [],
        messages: [],
        result: {
          message_backlog_count: this.messages.length,
          messages: batch.map((m) => ({
            id: m.id,
            body: m.body,
            attempts: m.attempts,
            lease_id: m.leaseId,
            timestamp_ms: 1_700_000_000_000,
            metadata: {
              'CF-sourceMessageSource': 'r2',
              'CF-Content-Type': m.contentType,
            },
          })),
        },
      });
    }
    if (req.url?.endsWith('/messages/ack')) {
      const { acks = [] } = body as { acks?: { lease_id: string }[] };
      const leases = new Set(acks.map((a) => a.lease_id));
      for (let i = this.messages.length - 1; i >= 0; i--) {
        if (leases.has(this.messages[i]!.leaseId!)) this.messages.splice(i, 1);
      }
      return reply(200, {
        success: true,
        errors: [],
        messages: [],
        result: { ackCount: leases.size, retryCount: 0, warnings: {} },
      });
    }
    reply(404, {
      success: false,
      errors: [{ code: 7003, message: 'No route' }],
    });
  }
}

/** The body R2 publishes for an object event (documented example shape). */
function r2Event(
  action: string,
  key: string,
  extra: Record<string, unknown> = {},
) {
  return {
    account: 'acc-123',
    action,
    bucket: 'streaming-originals',
    object: { key, size: 1024, eTag: 'c846ff7a18f28c2e262116d6e8719ef0' },
    eventTime: '2026-12-01T10:00:00.000Z',
    ...extra,
  };
}

describe('CloudflareQueueObjectEventSource', () => {
  const fake = new FakeCloudflareQueue();
  let baseUrl: string;
  let values: Partial<Record<keyof Env, unknown>>;
  const config = {
    get: (key: keyof Env) => values[key],
  } as unknown as ConfigService<Env, true>;
  const adapter = () => new CloudflareQueueObjectEventSource(config);

  beforeAll(async () => {
    await new Promise<void>((resolve) =>
      fake.server.listen(0, '127.0.0.1', resolve),
    );
    baseUrl = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}/client/v4/`;
  });
  afterAll(() => new Promise((resolve) => fake.server.close(resolve)));

  beforeEach(() => {
    fake.reset();
    values = {
      CLOUDFLARE_API_BASE_URL: baseUrl,
      CLOUDFLARE_ACCOUNT_ID: 'acc-123',
      CLOUDFLARE_QUEUE_ID: 'queue-456',
      CLOUDFLARE_API_TOKEN: 'secret-token',
      OBJECT_EVENTS_VISIBILITY_TIMEOUT_SECONDS: 60,
    };
  });

  describe('pull', () => {
    it('pulls with the batch size and visibility timeout, authenticated', async () => {
      await adapter().receive(10);

      expect(fake.requests).toEqual([
        {
          method: 'POST',
          path: '/client/v4/accounts/acc-123/queues/queue-456/messages/pull',
          authorization: 'Bearer secret-token',
          body: { batch_size: 10, visibility_timeout_ms: 60_000 },
        },
      ]);
    });

    it('reads R2 object-create events (base64 JSON bodies)', async () => {
      fake.publish('m-1', r2Event('PutObject', 'originals/ast_1/source'));
      fake.publish(
        'm-2',
        r2Event('CompleteMultipartUpload', 'originals/ast_2/source'),
      );
      fake.publish(
        'm-3',
        r2Event('CopyObject', 'originals/ast_3/source', {
          copySource: { bucket: 'b', object: 'o' },
        }),
      );

      const messages = await adapter().receive(10);

      expect(messages[0]).toEqual({
        kind: 'event',
        messageId: 'm-1',
        receipt: 'lease-1',
        attempts: 1,
        event: {
          type: 'object-created',
          bucket: 'streaming-originals',
          key: 'originals/ast_1/source',
          sizeBytes: 1024,
          eTag: 'c846ff7a18f28c2e262116d6e8719ef0',
          occurredAt: new Date('2026-12-01T10:00:00.000Z'),
          providerAction: 'PutObject',
        },
      });
      expect(messages.map((m) => m.kind === 'event' && m.event.type)).toEqual([
        'object-created',
        'object-created',
        'object-created',
      ]);
    });

    it('marks delete events as other', async () => {
      fake.publish('m-1', {
        ...r2Event('DeleteObject', 'originals/ast_1/source'),
        object: { key: 'originals/ast_1/source' },
      });

      const [message] = await adapter().receive(10);

      expect(message).toMatchObject({
        kind: 'event',
        event: {
          type: 'other',
          providerAction: 'DeleteObject',
          sizeBytes: null,
          eTag: null,
        },
      });
    });

    it('reads a text body as plain JSON', async () => {
      fake.publish(
        'm-1',
        r2Event('PutObject', 'originals/ast_1/source'),
        'text',
      );

      const [message] = await adapter().receive(10);

      expect(message).toMatchObject({
        kind: 'event',
        event: { key: 'originals/ast_1/source' },
      });
    });

    it('reports a body that is not JSON as malformed, keeping its receipt', async () => {
      fake.publish('m-1', 'not json at all', 'text');

      const [message] = await adapter().receive(10);

      expect(message).toEqual({
        kind: 'malformed',
        messageId: 'm-1',
        receipt: 'lease-1',
        attempts: 1,
        reason: 'body is not JSON',
      });
    });

    it('reports JSON that is not an R2 event as malformed, saying why', async () => {
      fake.publish('m-1', { action: 'PutObject', bucket: 'b', object: {} });

      const [message] = await adapter().receive(10);

      expect(message).toMatchObject({ kind: 'malformed' });
      expect(message!.kind === 'malformed' && message.reason).toContain(
        'object.key',
      );
    });
  });

  describe('ack and redelivery', () => {
    it('acknowledges by lease id, after which the message is gone', async () => {
      fake.publish('m-1', r2Event('PutObject', 'originals/ast_1/source'));
      const source = adapter();
      const [message] = await source.receive(10);

      await source.acknowledge([message!.receipt]);

      expect(fake.requests[1]).toMatchObject({
        path: '/client/v4/accounts/acc-123/queues/queue-456/messages/ack',
        authorization: 'Bearer secret-token',
        body: { acks: [{ lease_id: 'lease-1' }] },
      });
      fake.expireLeases();
      expect(await source.receive(10)).toEqual([]);
    });

    it('gets an unacknowledged message again, with attempts counted', async () => {
      fake.publish('m-1', r2Event('PutObject', 'originals/ast_1/source'));
      const source = adapter();
      await source.receive(10);

      fake.expireLeases();
      const [again] = await source.receive(10);

      expect(again).toMatchObject({
        messageId: 'm-1',
        attempts: 2,
        receipt: 'lease-2',
      });
    });

    it('makes no request to acknowledge nothing', async () => {
      await adapter().acknowledge([]);

      expect(fake.requests).toEqual([]);
    });
  });

  describe('failures (all transient)', () => {
    it('reports an HTTP error with the API errors', async () => {
      fake.failNext = {
        status: 403,
        body: JSON.stringify({
          success: false,
          errors: [{ code: 10000, message: 'Authentication error' }],
        }),
      };

      const error = await adapter()
        .receive(10)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ObjectEventSourceError);
      expect(error).toMatchObject({ status: 403 });
      expect((error as Error).message).toContain('10000 Authentication error');
    });

    it('reports success: false even on 200', async () => {
      fake.failNext = {
        status: 200,
        body: JSON.stringify({
          success: false,
          errors: [{ code: 1, message: 'nope' }],
        }),
      };

      await expect(adapter().acknowledge(['lease-1'])).rejects.toBeInstanceOf(
        ObjectEventSourceError,
      );
    });

    it('reports a non-JSON error page', async () => {
      fake.failNext = { status: 502, body: '<html>Bad gateway</html>' };

      await expect(adapter().receive(10)).rejects.toThrow(
        /502: <html>Bad gateway/,
      );
    });

    it('reports a pull result of an unexpected shape', async () => {
      fake.failNext = {
        status: 200,
        body: JSON.stringify({
          success: true,
          result: { messages: [{ id: 'x' }] },
        }),
      };

      await expect(adapter().receive(10)).rejects.toThrow(/unexpected shape/);
    });

    it('reports an unreachable API', async () => {
      values.CLOUDFLARE_API_BASE_URL = 'http://127.0.0.1:1/client/v4';

      await expect(adapter().receive(10)).rejects.toBeInstanceOf(
        ObjectEventSourceError,
      );
    });

    it('refuses to call without credentials', async () => {
      values.CLOUDFLARE_API_TOKEN = undefined;

      await expect(adapter().receive(10)).rejects.toThrow(/not configured/);
      expect(fake.requests).toEqual([]);
    });
  });
});
