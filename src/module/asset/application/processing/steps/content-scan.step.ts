import { Injectable } from '@nestjs/common';
import { ContentScanner } from '../../../../../common/media/content-scanner.port.js';
import { ObjectKeys } from '../../../domain/object-keys.js';
import {
  STEPS,
  type PipelineStep,
  type StepContext,
} from '../pipeline-step.js';

/**
 * The malware-scan hook (ADR 019) for generic files. The default scanner accepts everything;
 * a real one (e.g. ClamAV) plugs in behind `ContentScanner`. Nothing is recorded but the
 * checkpoint.
 */
@Injectable()
export class ContentScanStep implements PipelineStep {
  readonly name = STEPS.contentScan;

  constructor(private readonly scanner: ContentScanner) {}

  async run({ asset, session, run }: StepContext): Promise<void> {
    await this.scanner.scan({
      location: ObjectKeys.original(asset.id),
      sizeBytes: session.expectedSizeBytes,
      signal: run.signal,
    });
  }
}
