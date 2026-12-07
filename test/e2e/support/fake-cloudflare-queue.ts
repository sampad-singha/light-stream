import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';

interface QueuedMessage {
  id: string;
  /** Base64 of the JSON body, as R2 publishes it (`CF-Content-Type: json`). */
  body: string;
  attempts: number;
  leaseId?: string;
  /** The visibility timeout: unacknowledged after this, it is delivered again. */
  leasedUntil?: number;
}

/**
 * Cloudflare Queues' HTTP pull API (pull + ack, developers.cloudflare.com/queues) for the E2E
 * worker, which polls it as OBJECT_EVENTS_SOURCE=cloudflare-queue. Tests publish R2 event
 * notifications, duplicates included; the token is checked as Cloudflare would.
 */
export class FakeCloudflareQueue {
  readonly messages: QueuedMessage[] = [];
  readonly acknowledged: string[] = [];
  private server: Server | undefined;
  private leases = 0;

  constructor(
    private readonly options: { host: string; port: number; token: string },
  ) {}

  async start(): Promise<void> {
    const server = createServer((req, res) => void this.handle(req, res));
    server.listen(this.options.port, this.options.host);
    await once(server, 'listening');
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Publishes an R2 `object-create` notification for a key in the given bucket. */
  publishObjectCreated(
    messageId: string,
    event: { bucket: string; key: string; size: number; eTag: string },
  ): void {
    const body = {
      account: 'e2e-account',
      action: 'PutObject',
      bucket: event.bucket,
      object: { key: event.key, size: event.size, eTag: event.eTag },
      eventTime: new Date().toISOString(),
    };
    this.messages.push({
      id: messageId,
      attempts: 0,
      body: Buffer.from(JSON.stringify(body)).toString('base64'),
    });
  }

  /** Messages not yet acknowledged. */
  get pending(): number {
    return this.messages.length;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    const reply = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.headers.authorization !== `Bearer ${this.options.token}`) {
      return reply(403, {
        success: false,
        errors: [{ code: 10000, message: 'Authentication error' }],
      });
    }
    const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
    if (req.url?.endsWith('/messages/pull')) {
      const size = Number(body.batch_size ?? 10);
      const visibilityMs = Number(body.visibility_timeout_ms ?? 30_000);
      const now = Date.now();
      const batch = this.messages
        .filter((m) => !m.leaseId || (m.leasedUntil ?? 0) < now)
        .slice(0, size);
      for (const m of batch) {
        m.attempts += 1;
        m.leaseId = `lease-${++this.leases}`;
        m.leasedUntil = now + visibilityMs;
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
            timestamp_ms: Date.now(),
            metadata: {
              'CF-sourceMessageSource': 'r2',
              'CF-Content-Type': 'json',
            },
          })),
        },
      });
    }
    if (req.url?.endsWith('/messages/ack')) {
      const acks = (body.acks ?? []) as { lease_id: string }[];
      const leases = new Set(acks.map((a) => a.lease_id));
      for (let i = this.messages.length - 1; i >= 0; i--) {
        const message = this.messages[i]!;
        if (message.leaseId && leases.has(message.leaseId)) {
          this.acknowledged.push(message.id);
          this.messages.splice(i, 1);
        }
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
