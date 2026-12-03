import type { ObjectLocation } from '../storage/storage.port.js';

/**
 * Port: a malware scan of an uploaded file (ADR 019). Only a hook for now: the default
 * adapter accepts everything. A real scanner (e.g. ClamAV) throws a permanent `DomainError`
 * (`readonly permanent = true`) when it finds something, so the asset fails without retries.
 */
export abstract class ContentScanner {
  /** Shown in logs. */
  abstract readonly name: string;

  abstract scan(input: {
    location: ObjectLocation;
    sizeBytes: number;
    signal: AbortSignal;
  }): Promise<void>;
}
