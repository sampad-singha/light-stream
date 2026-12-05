import { Injectable } from '@nestjs/common';
import { EdgeDenyList } from '../../common/edge/edge-deny-list.port.js';

/** `EDGE_DENY_LIST=none` (local dev, CI): nothing is written; callers check `enabled`. */
@Injectable()
export class NoEdgeDenyList extends EdgeDenyList {
  readonly name = 'none';
  readonly enabled = false;

  block(): Promise<void> {
    return Promise.resolve();
  }
}
