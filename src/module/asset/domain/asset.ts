import {
  canTransition,
  STATUS_EVENT_TYPES,
  type AssetStatus,
  type AssetType,
  type PublishedEventType,
} from './asset-status.js';
import {
  InvalidStateTransitionError,
  MissingErrorCodeError,
} from './errors.js';
import { failureMessage } from './failure-messages.js';

export type AssetMetadata = Readonly<Record<string, unknown>>;

export interface AssetProps {
  id: string;
  type: AssetType;
  status: AssetStatus;
  version: number;
  metadata: AssetMetadata;
  /**
   * The real type, from the bytes (Task 8). Set once validation passes; delivery serves the
   * file as this type, never as the declared one.
   */
  detectedContentType: string | null;
  errorCode: string | null;
  profileVersion: number | null;
  /** When the status last changed: readyAt / failedAt for GC, deletingSince for deletion. */
  statusChangedAt: Date;
  /** When the last reference was removed (detach). Written by the references, not here. */
  lastDetachedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Recorded on every status change Main hears about (not `queued` or `deleting`); the
 * repository writes it to the outbox in the same transaction.
 */
export interface AssetStatusChanged {
  eventType: PublishedEventType;
  assetId: string;
  assetType: AssetType;
  /** The asset version this change produced. */
  assetVersion: number;
  from: AssetStatus;
  to: AssetStatus;
  errorCode: string | null;
  /** Facts the event carries (the `ready` event's renditions, ADR 021). Never keys or URLs. */
  data?: Readonly<Record<string, unknown>>;
  occurredAt: Date;
}

export interface TransitionOptions {
  at: Date;
  /** Required when moving to `failed`. */
  errorCode?: string;
  /** Facts for the change's event (ADR 021). */
  data?: Readonly<Record<string, unknown>>;
}

/**
 * Aggregate root for one uploaded file. Status only changes through `transitionTo`, which
 * rejects moves not on the state diagram, increments `version` and records an event.
 */
export class Asset {
  private props: AssetProps;
  private pending: AssetStatusChanged[] = [];
  /** Version currently stored in the database; 0 for an asset not yet persisted. */
  private storedVersion: number;

  private constructor(props: AssetProps, storedVersion: number) {
    this.props = { ...props };
    this.storedVersion = storedVersion;
  }

  /** A new asset waiting for its upload. Creation is not a status change, so no event. */
  static create(input: { id: string; type: AssetType; at: Date }): Asset {
    return new Asset(
      {
        id: input.id,
        type: input.type,
        status: 'pending_upload',
        version: 1,
        metadata: {},
        detectedContentType: null,
        errorCode: null,
        profileVersion: null,
        statusChangedAt: input.at,
        lastDetachedAt: null,
        createdAt: input.at,
        updatedAt: input.at,
      },
      0,
    );
  }

  /** Rebuilds an asset loaded from storage. */
  static restore(props: AssetProps): Asset {
    return new Asset(props, props.version);
  }

  get id(): string {
    return this.props.id;
  }
  get type(): AssetType {
    return this.props.type;
  }
  get status(): AssetStatus {
    return this.props.status;
  }
  get version(): number {
    return this.props.version;
  }
  get metadata(): AssetMetadata {
    return this.props.metadata;
  }
  get errorCode(): string | null {
    return this.props.errorCode;
  }
  get detectedContentType(): string | null {
    return this.props.detectedContentType;
  }
  get statusChangedAt(): Date {
    return this.props.statusChangedAt;
  }
  get lastDetachedAt(): Date | null {
    return this.props.lastDetachedAt;
  }
  get profileVersion(): number | null {
    return this.props.profileVersion;
  }
  get createdAt(): Date {
    return this.props.createdAt;
  }
  get updatedAt(): Date {
    return this.props.updatedAt;
  }
  get persistedVersion(): number {
    return this.storedVersion;
  }
  get isNew(): boolean {
    return this.storedVersion === 0;
  }

  canTransitionTo(to: AssetStatus): boolean {
    return canTransition(this.props.status, to);
  }

  transitionTo(to: AssetStatus, options: TransitionOptions): void {
    const from = this.props.status;
    if (to === 'pending_upload' || !canTransition(from, to)) {
      throw new InvalidStateTransitionError('Asset', this.id, from, to);
    }
    if (to === 'failed' && !options.errorCode) {
      throw new MissingErrorCodeError('Asset', this.id);
    }

    // Failure keeps its code; a retry (back to queued) clears it.
    const errorCode =
      to === 'failed'
        ? options.errorCode!
        : to === 'queued'
          ? null
          : this.props.errorCode;

    this.props = {
      ...this.props,
      status: to,
      version: this.props.version + 1,
      errorCode,
      statusChangedAt: options.at,
      updatedAt: options.at,
    };
    const eventType = STATUS_EVENT_TYPES[to];
    if (!eventType) return;
    this.pending.push({
      eventType,
      assetId: this.id,
      assetType: this.type,
      assetVersion: this.props.version,
      from,
      to,
      errorCode,
      ...(options.data ? { data: options.data } : {}),
      occurredAt: options.at,
    });
  }

  /**
   * Validation found the real type. Not a status change: no version bump, no event; the next
   * status change (`ready`) carries it.
   */
  recordDetectedContentType(contentType: string, at: Date): void {
    this.props = {
      ...this.props,
      detectedContentType: contentType,
      updatedAt: at,
    };
  }

  /**
   * Adds facts found while processing (size, dimensions, duration…) to `metadata`. Keys
   * given replace the same keys; others are kept, so each step adds its own.
   */
  recordMetadata(facts: Readonly<Record<string, unknown>>, at: Date): void {
    this.props = {
      ...this.props,
      metadata: { ...this.props.metadata, ...facts },
      updatedAt: at,
    };
  }

  /** The encoding profile its video outputs are made with (`v{version}/`). */
  useProfileVersion(version: number, at: Date): void {
    this.props = { ...this.props, profileVersion: version, updatedAt: at };
  }

  /** Events recorded since the last save, oldest first. */
  get pendingEvents(): readonly AssetStatusChanged[] {
    return this.pending;
  }

  toProps(): Readonly<AssetProps> {
    return { ...this.props };
  }

  /** Called by the repository after the write is committed to the transaction. */
  markPersisted(): void {
    this.storedVersion = this.props.version;
    this.pending = [];
  }
}

/**
 * The webhook's `data` for a status change (ADR 022): the status and asset type, plus
 * `errorCode` and `errorMessage` on failure and the ready facts (ADR 021) on completion.
 * Never storage keys or URLs. Stored in the outbox as it is sent, so a replay sends the same.
 */
export function eventData(
  event: AssetStatusChanged,
): Readonly<Record<string, unknown>> {
  return {
    status: event.to,
    assetType: event.assetType,
    ...(event.to === 'failed' && event.errorCode
      ? {
          errorCode: event.errorCode,
          errorMessage: failureMessage(event.errorCode),
        }
      : {}),
    ...(event.to === 'ready' ? event.data : {}),
  };
}
