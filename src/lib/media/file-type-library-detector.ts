import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
// file-type is ESM-only; this project is ESM too (package.json "type": "module"), so a
// plain static import works in Nest's build, the tests and the worker alike.
import { fileTypeFromBuffer } from 'file-type';
import {
  FileTypeDetector,
  type ByteSource,
  type FileTypeDetection,
} from '../../common/media/file-type-detector.port.js';
import type { Env } from '../../config/env.schema.js';
import { firstSignificantChar, looksLikeText } from './text-sniff.js';
import {
  readZipDirectory,
  type ZipEntry,
  type ZipLimits,
} from './zip-directory.js';

const MIME = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
} as const;

/**
 * `FileTypeDetector` (ADR 019):
 * - signatures: the `file-type` package, on the head of the file only;
 * - ZIP containers (DOCX, PPTX, XLSX, plain ZIP…): our own reading of the central
 *   directory, by entry names, never decompressing anything. `file-type` would walk the
 *   local headers and inflate `[Content_Types].xml`;
 * - text (CSV, JSON, plain text), which has no signature: valid text in the head, told
 *   apart by the declared type.
 */
@Injectable()
export class FileTypeLibraryDetector extends FileTypeDetector {
  private readonly headBytes: number;
  private readonly zipLimits: ZipLimits;

  constructor(config: ConfigService<Env, true>) {
    super();
    this.headBytes = config.get('VALIDATION_HEAD_SIZE', { infer: true });
    this.zipLimits = {
      maxDirectoryBytes: config.get('VALIDATION_ZIP_MAX_DIRECTORY_SIZE', {
        infer: true,
      }),
      maxEntries: config.get('VALIDATION_ZIP_MAX_ENTRIES', { infer: true }),
    };
  }

  async detect(
    source: ByteSource,
    hints: { declaredContentType: string },
  ): Promise<FileTypeDetection> {
    if (source.sizeBytes === 0) return { status: 'unknown' };
    const head = await source.read(
      0,
      Math.min(source.sizeBytes, this.headBytes) - 1,
    );

    if (isZip(head)) return this.detectZip(source);

    const found = await fileTypeFromBuffer(head);
    if (found) {
      return {
        status: 'known',
        mime: found.mime,
        extension: found.ext,
        macroEnabled: false,
      };
    }

    const truncated = head.length < source.sizeBytes;
    if (looksLikeText(head, truncated)) {
      return text(head, truncated, hints.declaredContentType);
    }
    return { status: 'unknown' };
  }

  private async detectZip(source: ByteSource): Promise<FileTypeDetection> {
    const directory = await readZipDirectory(source, this.zipLimits);
    if (!directory.ok) return { status: 'corrupt', reason: directory.reason };
    return { status: 'known', ...classifyZip(directory.entries) };
  }
}

/** Local file header, empty archive, or spanned-archive marker. */
function isZip(head: Uint8Array): boolean {
  return (
    head.length >= 4 &&
    head[0] === 0x50 &&
    head[1] === 0x4b &&
    ((head[2] === 0x03 && head[3] === 0x04) ||
      (head[2] === 0x05 && head[3] === 0x06) ||
      (head[2] === 0x07 && head[3] === 0x08))
  );
}

/** What a ZIP holds, from its entry names alone. */
export function classifyZip(entries: readonly ZipEntry[]): {
  mime: string;
  extension: string;
  macroEnabled: boolean;
} {
  const names = entries.map((e) => e.name);
  const has = (name: string) => names.includes(name);
  const under = (prefix: string) => names.some((n) => n.startsWith(prefix));
  // VBA lives in vbaProject.bin (word/, ppt/ or xl/); that file is what makes a docm a docm.
  // Only an Office document runs it: inside a plain archive it is just a file.
  const macroEnabled = names.some((n) => /(^|\/)vbaProject\.bin$/i.test(n));

  if (has('[Content_Types].xml')) {
    if (under('word/'))
      return { mime: MIME.docx, extension: 'docx', macroEnabled };
    if (under('ppt/'))
      return { mime: MIME.pptx, extension: 'pptx', macroEnabled };
    if (under('xl/'))
      return { mime: MIME.xlsx, extension: 'xlsx', macroEnabled };
  }
  const plain = { macroEnabled: false };
  if (has('META-INF/MANIFEST.MF')) {
    return { mime: 'application/java-archive', extension: 'jar', ...plain };
  }
  if (names.some((n) => /^classes\d*\.dex$/.test(n))) {
    return {
      mime: 'application/vnd.android.package-archive',
      extension: 'apk',
      ...plain,
    };
  }
  return { mime: 'application/zip', extension: 'zip', ...plain };
}

/**
 * Text has no signature, so the declared type picks the format, and only among text types:
 * JSON must start like JSON; anything not declared as CSV or JSON is plain text.
 */
function text(
  head: Uint8Array,
  truncated: boolean,
  declaredContentType: string,
): FileTypeDetection {
  const declared = (declaredContentType.split(';')[0] ?? '')
    .trim()
    .toLowerCase();
  const plain = {
    status: 'known',
    mime: 'text/plain',
    extension: 'txt',
    macroEnabled: false,
  } as const;
  if (declared === 'text/csv') {
    return { ...plain, mime: 'text/csv', extension: 'csv' };
  }
  if (declared === 'application/json') {
    const first = firstSignificantChar(head, truncated);
    return first === '{' || first === '['
      ? { ...plain, mime: 'application/json', extension: 'json' }
      : plain;
  }
  return plain;
}
