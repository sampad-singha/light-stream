import { Injectable } from '@nestjs/common';
import {
  ObjectEventSource,
  type ReceivedMessage,
} from '../../common/object-events/object-event-source.port.js';

/**
 * `OBJECT_EVENTS_SOURCE=none` (the local default): no events. The complete call from Main
 * is the primary trigger, so this is a correct setup, not a degraded one (ADR 017).
 */
@Injectable()
export class NoObjectEventSource extends ObjectEventSource {
  readonly name = 'none';

  receive(): Promise<ReceivedMessage[]> {
    return Promise.resolve([]);
  }

  acknowledge(): Promise<void> {
    return Promise.resolve();
  }
}
