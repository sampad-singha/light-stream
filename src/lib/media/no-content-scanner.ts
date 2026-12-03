import { Injectable } from '@nestjs/common';
import { ContentScanner } from '../../common/media/content-scanner.port.js';

/** No scanning yet: the pipeline step is a hook a real scanner plugs into (ADR 019). */
@Injectable()
export class NoContentScanner extends ContentScanner {
  readonly name = 'none';

  async scan(): Promise<void> {}
}
