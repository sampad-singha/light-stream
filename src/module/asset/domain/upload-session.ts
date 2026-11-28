import { InvalidStateTransitionError } from './errors.js';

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
  /** Declared by the client: a hint, verified again after upload. */
  expectedSizeBytes: number;
  /** Declared by the client: a hint, verified again from the bytes. */
  expectedContentType: string;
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
    mode: UploadMode;
    objectKey: string;
    expectedSizeBytes: number;
    expectedContentType: string;
    expiresAt: Date;
    at: Date;
  }): UploadSession {
    const { at, ...fields } = input;
    return new UploadSession({
      ...fields,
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
  get state(): UploadSessionState {
    return this.props.state;
  }
  get objectKey(): string {
    return this.props.objectKey;
  }
  get expiresAt(): Date {
    return this.props.expiresAt;
  }

  isExpiredAt(now: Date): boolean {
    return this.props.expiresAt.getTime() <= now.getTime();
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
