import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { FakeClock } from '../../../test/support/fake-clock.js';
import type { OutgoingEvent } from '../../common/events/event-publisher.port.js';
import {
  HttpWebhookPublisher,
  type WebhookEndpointSettings,
} from './http-webhook-publisher.js';
import { verifyWebhookSignature } from './webhook-signature.js';

const secret = 'q0dJ3m6Wb0r5o7pQyB8xg1Vf2uN4kL9sT3hR6cE1aZw=';
const event: OutgoingEvent = {
  eventId: 'evt_01',
  eventType: 'asset.uploaded',
  correlationId: 'req-123',
  envelope: { eventId: 'evt_01', eventType: 'asset.uploaded', data: {} },
};

interface Received {
  headers: IncomingMessage['headers'];
  body: string;
}

let server: Server;
let url: string;
let received: Received[];
let respond: (res: ServerResponse) => void;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      respond(res);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
});

afterAll(async () => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  received = [];
  respond = (res) => res.writeHead(204).end();
});

function publisherFor(
  overrides: Partial<WebhookEndpointSettings> = {},
  clock = new FakeClock(new Date('2026-12-05T12:00:00.000Z')),
) {
  const endpoint: WebhookEndpointSettings = {
    url,
    keyId: 'wh-1',
    secret,
    timeoutMs: 1_000,
    ...overrides,
  };
  return { publisher: new HttpWebhookPublisher(endpoint, clock), clock };
}

const signal = () => new AbortController().signal;

describe('HttpWebhookPublisher', () => {
  it('is disabled without a URL', () => {
    expect(publisherFor({ url: undefined }).publisher.enabled).toBe(false);
    expect(publisherFor().publisher.enabled).toBe(true);
  });

  it('POSTs the envelope as JSON with the signature headers', async () => {
    const { publisher, clock } = publisherFor();

    await expect(publisher.publish(event, signal())).resolves.toEqual({
      outcome: 'delivered',
      statusCode: 204,
    });

    const [request] = received;
    expect(JSON.parse(request!.body)).toEqual(event.envelope);
    expect(request!.headers).toMatchObject({
      'content-type': 'application/json',
      'x-streaming-key-id': 'wh-1',
      'x-streaming-event-id': 'evt_01',
      'x-streaming-event-type': 'asset.uploaded',
      'x-correlation-id': 'req-123',
      'x-streaming-timestamp': String(clock.now().getTime() / 1000),
    });
    expect(
      verifyWebhookSignature({
        secrets: { 'wh-1': secret },
        keyId: request!.headers['x-streaming-key-id'] as string,
        timestamp: request!.headers['x-streaming-timestamp'] as string,
        signature: request!.headers['x-streaming-signature'] as string,
        rawBody: request!.body,
        nowSeconds: clock.now().getTime() / 1000,
      }).ok,
    ).toBe(true);
  });

  it('signs each attempt with the time it is sent', async () => {
    const { publisher, clock } = publisherFor();
    await publisher.publish(event, signal());
    clock.advance(65_000);
    await publisher.publish(event, signal());

    const [first, second] = received;
    expect(Number(second!.headers['x-streaming-timestamp'])).toBe(
      Number(first!.headers['x-streaming-timestamp']) + 65,
    );
    expect(second!.headers['x-streaming-signature']).not.toBe(
      first!.headers['x-streaming-signature'],
    );
    expect(second!.headers['x-streaming-event-id']).toBe('evt_01');
  });

  it('does not follow redirects', async () => {
    respond = (res) =>
      res.writeHead(307, { location: `${url}/elsewhere` }).end();

    await expect(
      publisherFor().publisher.publish(event, signal()),
    ).resolves.toMatchObject({ outcome: 'failed', statusCode: 307 });
    expect(received).toHaveLength(1);
  });

  it('passes Retry-After on a 429', async () => {
    respond = (res) => res.writeHead(429, { 'retry-after': '7' }).end();

    await expect(
      publisherFor().publisher.publish(event, signal()),
    ).resolves.toMatchObject({ outcome: 'failed', retryAfterMs: 7_000 });
  });

  it('fails a request that takes longer than the timeout', async () => {
    respond = () => undefined; // never answers

    await expect(
      publisherFor({ timeoutMs: 200 }).publisher.publish(event, signal()),
    ).resolves.toEqual({
      outcome: 'failed',
      reason: 'No response within 200 ms',
      endpointRefused: false,
    });
  });

  it('fails when nothing listens', async () => {
    const result = await publisherFor({
      url: 'http://127.0.0.1:9/hook',
    }).publisher.publish(event, signal());

    expect(result).toMatchObject({
      outcome: 'failed',
      reason: expect.stringMatching(/^Request failed/),
    });
  });

  it('stops when the caller aborts (shutdown)', async () => {
    respond = () => undefined;
    const controller = new AbortController();
    const pending = publisherFor({ timeoutMs: 5_000 }).publisher.publish(
      event,
      controller.signal,
    );
    setTimeout(() => controller.abort(), 50);

    await expect(pending).resolves.toMatchObject({
      outcome: 'failed',
      reason: 'Aborted (shutdown)',
    });
  });
});
