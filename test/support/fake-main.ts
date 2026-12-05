import { once } from 'node:events';
import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  verifyWebhookSignature,
  WEBHOOK_HEADERS,
  type VerifyResult,
} from '../../src/lib/webhooks/webhook-signature.js';

export interface ReceivedWebhook {
  readonly headers: IncomingHttpHeaders;
  readonly rawBody: string;
  readonly body: Record<string, unknown>;
  readonly eventId: string;
  readonly timestamp: number;
  readonly verified: VerifyResult;
  readonly receivedAt: number;
}

/** What Main answers to one request; `delayMs` holds the answer back (a slow Main). */
export interface FakeAnswer {
  status: number;
  headers?: Record<string, string>;
  delayMs?: number;
}

/**
 * Main's webhook endpoint for tests: verifies each request as docs/webhooks.md tells Main
 * to (raw body, current + previous key ids, 5 min drift) and answers 401 when that fails.
 * Otherwise it answers what `answer` says (204 by default).
 */
export class FakeMain {
  readonly received: ReceivedWebhook[] = [];
  /** Key id → secret: the set Main accepts. */
  secrets: Record<string, string> = {};
  answer: (request: ReceivedWebhook) => FakeAnswer = () => ({ status: 204 });
  /** Requests being answered now, per event id (to catch concurrent duplicates). */
  readonly inFlight = new Map<string, number>();
  maxInFlightPerEvent = 0;
  private server: Server | undefined;
  private port = 0;

  get url(): string {
    return `http://127.0.0.1:${this.port}/webhooks/streaming`;
  }

  /** Listens; again on the same port after `stop()` (Main recovering). */
  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => void this.handle(req.headers, chunks, res));
    });
    server.listen(this.port, '127.0.0.1');
    await once(server, 'listening');
    this.port = (server.address() as AddressInfo).port;
    this.server = server;
  }

  /** Stops listening: connections are refused (Main down). */
  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Requests whose signature verified, per event id. */
  verifiedFor(eventId: string): ReceivedWebhook[] {
    return this.received.filter((r) => r.eventId === eventId && r.verified.ok);
  }

  private async handle(
    headers: IncomingHttpHeaders,
    chunks: Buffer[],
    res: ServerResponse,
  ): Promise<void> {
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const header = (name: string) => {
      const value = headers[name];
      return Array.isArray(value) ? value[0] : value;
    };
    // Verified over the raw bytes, before parsing.
    const verified = verifyWebhookSignature({
      secrets: this.secrets,
      keyId: header(WEBHOOK_HEADERS.keyId),
      timestamp: header(WEBHOOK_HEADERS.timestamp),
      signature: header(WEBHOOK_HEADERS.signature),
      rawBody,
      nowSeconds: Math.floor(Date.now() / 1000),
    });
    const eventId = header(WEBHOOK_HEADERS.eventId) ?? '';
    const request: ReceivedWebhook = {
      headers,
      rawBody,
      body: JSON.parse(rawBody) as Record<string, unknown>,
      eventId,
      timestamp: Number(header(WEBHOOK_HEADERS.timestamp)),
      verified,
      receivedAt: Date.now(),
    };
    this.received.push(request);

    const inFlight = (this.inFlight.get(eventId) ?? 0) + 1;
    this.inFlight.set(eventId, inFlight);
    this.maxInFlightPerEvent = Math.max(this.maxInFlightPerEvent, inFlight);
    try {
      const answer = verified.ok ? this.answer(request) : { status: 401 };
      if (answer.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
      }
      if (!res.destroyed) {
        res.writeHead(answer.status, answer.headers ?? {}).end();
      }
    } finally {
      this.inFlight.set(eventId, (this.inFlight.get(eventId) ?? 1) - 1);
    }
  }
}
