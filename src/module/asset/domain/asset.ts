import {
  canTransition,
  STATUS_EVENT_TYPES,
  type AssetStatus,
  type AssetType,
} from './asset-status.js';
import {
  InvalidStateTransitionError,
  MissingErrorCodeError,
} from './errors.js';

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
  attached: boolean;
  profileVersion: number | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Recorded on every status change; the repository writes it to the outbox in the same transaction. */
export interface AssetStatusChanged {
  eventType: string;
  assetId: string;
  assetType: AssetType;
  /** The asset version this change produced. */
  assetVersion: number;
  from: AssetStatus;
  to: AssetStatus;
  errorCode: string | null;
  occurredAt: Date;
}

export interface TransitionOptions {
  at: Date;
  /** Required when moving to `failed`. */
  errorCode?: string;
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
        attached: false,
        profileVersion: null,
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
  get attached(): boolean {
    return this.props.attached;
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
      updatedAt: options.at,
    };
    this.pending.push({
      eventType: STATUS_EVENT_TYPES[to],
      assetId: this.id,
      assetType: this.type,
      assetVersion: this.props.version,
      from,
      to,
      errorCode,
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
