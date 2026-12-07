import {
  startEdgeStub,
  type EdgeStub,
} from '../../../edge/node-stub/edge-stub.js';
import { FakeMain, type ReceivedWebhook } from '../../support/fake-main.js';
import { e2eSettings, type E2ESettings } from './e2e-env.js';
import { FakeCloudflareQueue } from './fake-cloudflare-queue.js';
import { waitForStackReady } from './stack.js';
import { StreamingClient } from './streaming-client.js';
import { resetToxics } from './toxiproxy.js';

export interface E2E {
  settings: E2ESettings;
  /** Streaming's internal API, called as Main. */
  api: StreamingClient;
  /** Main: receives and verifies webhooks; renews playback for the "LMS player". */
  main: FakeMain;
  /** The Cloudflare Queues pull API the worker polls for object events. */
  cloudflare: FakeCloudflareQueue;
  /** The Node edge stub in front of the outputs bucket (edge/shared rules). */
  edge: EdgeStub;
  /** Verified webhooks of one asset, in arrival order. */
  webhooksFor(assetId: string): ReceivedWebhook[];
  /** Waits until Main has a verified webhook of this type for the asset. */
  waitForWebhook(
    assetId: string,
    eventType: string,
    timeoutMs?: number,
  ): Promise<ReceivedWebhook>;
  /** The LMS asking Main for a playback URL (Main calls Streaming). */
  renewPlayback(assetId: string): Promise<string>;
}

/**
 * Per test file: starts the fakes on their fixed ports (the containers know them) and the
 * edge stub, and waits for the stack. Files run one at a time (vitest.config.e2e.ts).
 */
export function useE2E(): E2E {
  const settings = e2eSettings();
  const api = new StreamingClient(settings);
  const main = new FakeMain({
    host: settings.fakeHost,
    port: settings.ports.fakeMain,
  });
  main.secrets = { [settings.secrets.webhookKeyId]: settings.secrets.webhook };
  const cloudflare = new FakeCloudflareQueue({
    host: settings.fakeHost,
    port: settings.ports.fakeCloudflare,
    token: settings.secrets.cloudflareToken,
  });
  const context: E2E = {
    settings,
    api,
    main,
    cloudflare,
    edge: undefined as unknown as EdgeStub,
    webhooksFor: (assetId: string) =>
      main.received.filter((w) => w.verified.ok && w.body.assetId === assetId),
    async waitForWebhook(
      assetId: string,
      eventType: string,
      timeoutMs = 120_000,
    ) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = context
          .webhooksFor(assetId)
          .find((w) => w.body.eventType === eventType);
        if (found) return found;
        if (Date.now() > deadline) {
          const seen = context
            .webhooksFor(assetId)
            .map((w) => w.body.eventType);
          throw new Error(
            `No ${eventType} webhook for ${assetId} in ${timeoutMs} ms (seen: ${seen.join(', ') || 'none'})`,
          );
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    },
    async renewPlayback(assetId: string) {
      const response = await fetch(
        `http://127.0.0.1:${settings.ports.fakeMain}/lms/playback-sessions`,
        { method: 'POST', body: JSON.stringify({ assetId }) },
      );
      if (!response.ok) throw new Error(`Renewal failed: ${response.status}`);
      return ((await response.json()) as { url: string }).url;
    },
  };

  // Main's own API for its LMS front end: a fresh playback URL from Streaming.
  main.route = async (req, res, rawBody) => {
    if (req.method !== 'POST' || req.url !== '/lms/playback-sessions') {
      return false;
    }
    const { assetId } = JSON.parse(rawBody) as { assetId: string };
    const session = await api.playbackSession(assetId);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(session));
    return true;
  };

  beforeAll(async () => {
    await main.start();
    await cloudflare.start();
    context.edge = await startEdgeStub({
      port: settings.ports.edge,
      vars: {
        DELIVERY_KEYS: JSON.stringify({
          [settings.secrets.deliveryKeyId]: settings.secrets.delivery,
        }),
        ALLOWED_ORIGINS: 'http://lms.e2e.test',
        // Tokens in this suite live seconds, not hours (docker-compose.e2e.yml).
        CLOCK_SKEW_SECONDS: '1',
      },
      storage: {
        endpoint: settings.storage.endpoint,
        region: settings.storage.region,
        accessKeyId: settings.storage.accessKeyId,
        secretAccessKey: settings.storage.secretAccessKey,
        forcePathStyle: settings.storage.forcePathStyle,
        bucket: settings.storage.outputs,
      },
    });
    await resetToxics();
    await waitForStackReady();
  });

  afterAll(async () => {
    // On a real R2 bucket, nothing is left behind (the deletion job removes every object).
    if (settings.provider === 'r2') await api.deleteCreated();
    await context.edge?.close();
    await cloudflare.stop();
    await main.stop();
  });

  return context;
}
