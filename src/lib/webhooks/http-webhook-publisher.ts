import { Injectable } from '@nestjs/common';
import { Clock } from '../../common/clock/clock.js';
import {
  EventPublisher,
  type OutgoingEvent,
  type PublishResult,
} from '../../common/events/event-publisher.port.js';
import { classifyWebhookResponse } from './webhook-response.js';
import { signWebhook, WEBHOOK_HEADERS } from './webhook-signature.js';

/** Where and how webhooks are sent, from `WEBHOOK_*` config. */
export abstract class WebhookEndpointSettings {
  /** Unset: the publisher is disabled and nothing is sent. */
  abstract readonly url: string | undefined;
  abstract readonly keyId: string | undefined;
  abstract readonly secret: string | undefined;
  abstract readonly timeoutMs: number;
}

/**
 * Sends each event as a signed `POST` to Main's webhook URL (ADR 022 §1–2). Every attempt is
 * signed afresh, with the current time, so a retry is never stale; the event id stays the
 * same. Redirects are not followed, and the response body is never read.
 */
@Injectable()
export class HttpWebhookPublisher extends EventPublisher {
  readonly name = 'webhook';

  constructor(
    private readonly endpoint: WebhookEndpointSettings,
    private readonly clock: Clock,
  ) {
    super();
  }

  get enabled(): boolean {
    return this.endpoint.url !== undefined;
  }

  async publish(
    event: OutgoingEvent,
    signal: AbortSignal,
  ): Promise<PublishResult> {
    const { url, keyId, secret, timeoutMs } = this.endpoint;
    if (url === undefined || keyId === undefined || secret === undefined) {
      throw new Error('No webhook endpoint is configured (WEBHOOK_URL)');
    }
    const body = JSON.stringify(event.envelope);
    const timestamp = Math.floor(this.clock.now().getTime() / 1000);
    const timeout = AbortSignal.timeout(timeoutMs);

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.any([signal, timeout]),
        headers: {
          'content-type': 'application/json',
          'user-agent': 'course-academy-streaming-webhooks/1',
          [WEBHOOK_HEADERS.signature]: signWebhook({ secret, timestamp, body }),
          [WEBHOOK_HEADERS.timestamp]: String(timestamp),
          [WEBHOOK_HEADERS.keyId]: keyId,
          [WEBHOOK_HEADERS.eventId]: event.eventId,
          [WEBHOOK_HEADERS.eventType]: event.eventType,
          [WEBHOOK_HEADERS.correlationId]: event.correlationId,
          ...(event.trace?.traceparent
            ? { traceparent: event.trace.traceparent }
            : {}),
          ...(event.trace?.tracestate
            ? { tracestate: event.trace.tracestate }
            : {}),
        },
        body,
      });
    } catch (error) {
      return {
        outcome: 'failed',
        reason: timeout.aborted
          ? `No response within ${timeoutMs} ms`
          : signal.aborted
            ? 'Aborted (shutdown)'
            : `Request failed: ${describe(error)}`,
        endpointRefused: false,
      };
    }
    // Only the status matters; drop the body so the connection is released.
    await response.body?.cancel().catch(() => undefined);
    return classifyWebhookResponse({
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
      now: this.clock.now(),
    });
  }
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // undici puts the reason (ECONNREFUSED, ENOTFOUND…) in `cause`.
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : '';
  return `${error.message}${cause}`;
}
