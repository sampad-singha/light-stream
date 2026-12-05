/**
 * One of Main's records that uses an asset (ADR 024): its type and id, e.g.
 * (`section_video`, `812`). An asset is attached while it has at least one. Attaching and
 * detaching the same record again changes nothing.
 */
export interface AssetReference {
  readonly assetId: string;
  readonly refType: string;
  readonly refId: string;
  readonly createdAt: Date;
}

/** Lowercase, starting with a letter: `section_video`, `course.cover`. */
export const REF_TYPE_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
/** Main's id as text: numbers, UUIDs, prefixed ids. */
export const REF_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** What an attach or detach left. */
export interface AttachmentState {
  readonly assetId: string;
  readonly attached: boolean;
  readonly referenceCount: number;
}
