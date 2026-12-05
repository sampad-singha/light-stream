import {
  InvalidStateTransitionError,
  UploadExpiredError,
  UploadNotOpenError,
} from './errors.js';
import type { UploadPlan } from './upload-plan.js';

export const UPLOAD_MODES = ['single', 'multipart'] as const;
export type UploadMode = (typeof UPLOAD_MODES)[number];

export const UPLOAD_SESSION_STATES = [
  'open',
  'completed',
  'expired',
  'aborted',
] as const;
export type UploadSessionState = (typeof UPLOAD_SESSION_STATES)[number];

export interface UploadSessionProps {
  id: string;
  assetId: string;
  mode: UploadMode;
  state: UploadSessionState;
  objectKey: string;
  /** Declared by the client: a hint, verified against storage on completion. */
  expectedSizeBytes: number;
  /** Declared by the client: a hint, verified again from the bytes (Task 8). */
  expectedContentType: string;
  /** Declared by the client, as given; sanitised wherever it is used. */
  fileName: string;
  /** Multipart only: the size of every part but the last. */
  partSizeBytes: number | null;
  /** Multipart only. */
  partCount: number | null;
  /** Multipart only: storage's upload id, set once storage has created the upload. */
  storageUploadId: string | null;
  /** The authenticated caller that created the session (the token's `sub`). */
  createdBy: string;
  /** The create request's `Idempotency-Key`, unique per `createdBy`. */
  idempotencyKey: string;
  expiresAt: Date;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** A time-limited slot for uploading one asset's original. Only `open` sessions can change. */
export class UploadSession {
  private constructor(private props: UploadSessionProps) {}

  static open(input: {
    id: string;
    assetId: string;
    objectKey: string;
    plan: UploadPlan;
    expectedSizeBytes: number;
    expectedContentType: string;
    fileName: string;
    createdBy: string;
    idempotencyKey: string;
    expiresAt: Date;
    at: Date;
  }): UploadSession {
    const { at, plan, ...fields } = input;
    return new UploadSession({
      ...fields,
      mode: plan.mode,
      partSizeBytes: plan.mode === 'multipart' ? plan.partSizeBytes : null,
      partCount: plan.mode === 'multipart' ? plan.partCount : null,
      storageUploadId: null,
      state: 'open',
      completedAt: null,
      createdAt: at,
      updatedAt: at,
    });
  }

  static restore(props: UploadSessionProps): UploadSession {
    return new UploadSession({ ...props });
  }

  get id(): string {
    return this.props.id;
  }
  get assetId(): string {
    return this.props.assetId;
  }
  get mode(): UploadMode {
    return this.props.mode;
  }
  get state(): UploadSessionState {
    return this.props.state;
  }
  get objectKey(): string {
    return this.props.objectKey;
  }

  /**
   * Where the original was uploaded: read it from here, not from the asset id. Originals
   * uploaded before Task 13 lie at `originals/{assetId}/source` (ADR 024).
   */
  get original(): { bucket: 'originals'; key: string } {
    return { bucket: 'originals', key: this.props.objectKey };
  }
  get expectedSizeBytes(): number {
    return this.props.expectedSizeBytes;
  }
  get expectedContentType(): string {
    return this.props.expectedContentType;
  }
  get fileName(): string {
    return this.props.fileName;
  }
  get storageUploadId(): string | null {
    return this.props.storageUploadId;
  }
  get expiresAt(): Date {
    return this.props.expiresAt;
  }
  get completedAt(): Date | null {
    return this.props.completedAt;
  }

  /** The upload rules fixed at creation. */
  get plan(): UploadPlan {
    const { mode, partSizeBytes, partCount } = this.props;
    if (mode === 'single') return { mode };
    if (partSizeBytes === null || partCount === null) {
      throw new Error(`Multipart upload session ${this.id} has no part layout`);
    }
    return { mode, partSizeBytes, partCount };
  }

  isExpiredAt(now: Date): boolean {
    return this.props.expiresAt.getTime() <= now.getTime();
  }

  /**
   * Throws unless the session still takes uploads at `now`: `UploadExpiredError` once its TTL
   * has passed (even before the sweeper marks it), `UploadNotOpenError` once completed or aborted.
   */
  assertOpenAt(now: Date): void {
    if (
      this.props.state === 'expired' ||
      (this.props.state === 'open' && this.isExpiredAt(now))
    ) {
      throw new UploadExpiredError(this.id);
    }
    if (this.props.state !== 'open') {
      throw new UploadNotOpenError(this.id, this.props.state);
    }
  }

  /** Whether a create request describes the same file as the one that opened this session. */
  matches(request: {
    fileName: string;
    contentType: string;
    sizeBytes: number;
  }): boolean {
    return (
      this.props.fileName === request.fileName &&
      this.props.expectedContentType === request.contentType &&
      this.props.expectedSizeBytes === request.sizeBytes
    );
  }

  complete(at: Date): void {
    this.leaveOpen('completed', at);
    this.props.completedAt = at;
  }

  expire(at: Date): void {
    this.leaveOpen('expired', at);
  }

  abort(at: Date): void {
    this.leaveOpen('aborted', at);
  }

  toProps(): Readonly<UploadSessionProps> {
    return { ...this.props };
  }

  private leaveOpen(to: UploadSessionState, at: Date): void {
    if (this.props.state !== 'open') {
      throw new InvalidStateTransitionError(
        'UploadSession',
        this.id,
        this.props.state,
        to,
      );
    }
    this.props = { ...this.props, state: to, updatedAt: at };
  }
}
