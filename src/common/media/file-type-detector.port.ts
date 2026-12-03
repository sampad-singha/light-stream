/** Byte ranges of one object, read on demand (ranged GETs): nothing is downloaded whole. */
export interface ByteSource {
  readonly sizeBytes: number;
  /** Bytes `start`…`end`, both inclusive, clamped to the object. */
  read(start: number, end: number): Promise<Uint8Array>;
}

export type FileTypeDetection =
  | {
      status: 'known';
      /** Canonical, lowercase: `application/pdf`, `image/png`… */
      mime: string;
      /** Without the dot: `pdf`, `png`, `docx`… */
      extension: string;
      /** An Office (ZIP) document carrying VBA macros (`vbaProject.bin`). */
      macroEnabled: boolean;
    }
  /** No known format: not a recognised signature, and not text. */
  | { status: 'unknown' }
  /** A recognised container that can't be read (a ZIP without a valid central directory…). */
  | { status: 'corrupt'; reason: string };

/**
 * Port: the real type of a file, from its bytes (ADR 019). Reads only what it needs: the
 * head, plus a ZIP's central directory. It never extracts anything.
 */
export abstract class FileTypeDetector {
  /**
   * `declaredContentType` is used only to tell text formats apart (CSV, JSON, plain text),
   * which bytes alone can't. It never overrides a recognised signature.
   */
  abstract detect(
    source: ByteSource,
    hints: { declaredContentType: string },
  ): Promise<FileTypeDetection>;
}
