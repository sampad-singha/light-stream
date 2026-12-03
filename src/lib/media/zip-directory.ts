import type { ByteSource } from '../../common/media/file-type-detector.port.js';

/**
 * Reads a ZIP's central directory: entry names and declared sizes, nothing else (ADR 019).
 * Only two ranged reads: the tail (end-of-central-directory record) and the directory
 * itself. No entry is ever decompressed, so a zip bomb costs no more than its directory.
 */
export interface ZipEntry {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
}

export interface ZipLimits {
  /** Largest central directory read into memory. */
  maxDirectoryBytes: number;
  maxEntries: number;
}

export type ZipDirectory =
  { ok: true; entries: ZipEntry[] } | { ok: false; reason: string };

const EOCD = 0x06054b50;
const EOCD_SIZE = 22;
const MAX_COMMENT = 0xffff;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_LOCATOR_SIZE = 20;
const ZIP64_EOCD = 0x06064b50;
const ZIP64_EOCD_SIZE = 56;
const CENTRAL_HEADER = 0x02014b50;
const CENTRAL_HEADER_SIZE = 46;
/** UTF-8 names (general purpose flag bit 11); otherwise CP437, read as Latin-1. */
const UTF8_FLAG = 0x0800;

export async function readZipDirectory(
  source: ByteSource,
  limits: ZipLimits,
): Promise<ZipDirectory> {
  const size = source.sizeBytes;
  if (size < EOCD_SIZE) return fail('too small to be a ZIP archive');

  const tailStart = Math.max(0, size - EOCD_SIZE - MAX_COMMENT);
  const tail = await source.read(tailStart, size - 1);
  const eocdAt = findEndRecord(tail);
  if (eocdAt < 0) return fail('no end-of-central-directory record');
  const eocd = view(tail, eocdAt);

  if (eocd.getUint16(4, true) !== 0 || eocd.getUint16(6, true) !== 0) {
    return fail('multi-part ZIP archives are not supported');
  }
  let entryCount = eocd.getUint16(10, true);
  let directorySize = eocd.getUint32(12, true);
  let directoryOffset = eocd.getUint32(16, true);

  if (
    entryCount === 0xffff ||
    directorySize === 0xffffffff ||
    directoryOffset === 0xffffffff
  ) {
    const zip64 = await readZip64(source, tail, tailStart, eocdAt);
    if (!zip64.ok) return zip64;
    ({ entryCount, directorySize, directoryOffset } = zip64);
  }

  const eocdOffset = tailStart + eocdAt;
  if (directoryOffset + directorySize > eocdOffset) {
    return fail('the central directory overlaps the end of the archive');
  }
  if (directorySize > limits.maxDirectoryBytes) {
    return fail(
      `the central directory is ${directorySize} bytes, over the ${limits.maxDirectoryBytes}-byte limit`,
    );
  }
  if (entryCount > limits.maxEntries) {
    return fail(
      `${entryCount} entries, over the limit of ${limits.maxEntries}`,
    );
  }
  if (directorySize === 0) {
    return entryCount === 0
      ? { ok: true, entries: [] }
      : fail('entries declared but no central directory');
  }

  const directory = await source.read(
    directoryOffset,
    directoryOffset + directorySize - 1,
  );
  return parseEntries(directory, entryCount, limits.maxEntries);
}

/** The last end record whose comment fits in the tail; -1 when there is none. */
function findEndRecord(tail: Uint8Array): number {
  const data = view(tail, 0);
  for (let i = tail.length - EOCD_SIZE; i >= 0; i--) {
    if (data.getUint32(i, true) !== EOCD) continue;
    const commentLength = data.getUint16(i + 20, true);
    if (i + EOCD_SIZE + commentLength <= tail.length) return i;
  }
  return -1;
}

async function readZip64(
  source: ByteSource,
  tail: Uint8Array,
  tailStart: number,
  eocdAt: number,
): Promise<
  | {
      ok: true;
      entryCount: number;
      directorySize: number;
      directoryOffset: number;
    }
  | { ok: false; reason: string }
> {
  const locatorAt = eocdAt - ZIP64_LOCATOR_SIZE;
  if (
    locatorAt < 0 ||
    view(tail, 0).getUint32(locatorAt, true) !== ZIP64_LOCATOR
  ) {
    return fail('a ZIP64 archive without its locator');
  }
  const recordOffset = safeNumber(
    view(tail, 0).getBigUint64(locatorAt + 8, true),
  );
  if (
    recordOffset === null ||
    recordOffset + ZIP64_EOCD_SIZE > tailStart + locatorAt
  ) {
    return fail('a ZIP64 locator pointing outside the archive');
  }
  const record = view(
    await source.read(recordOffset, recordOffset + ZIP64_EOCD_SIZE - 1),
    0,
  );
  if (
    record.byteLength < ZIP64_EOCD_SIZE ||
    record.getUint32(0, true) !== ZIP64_EOCD
  ) {
    return fail('no ZIP64 end-of-central-directory record');
  }
  const entryCount = safeNumber(record.getBigUint64(32, true));
  const directorySize = safeNumber(record.getBigUint64(40, true));
  const directoryOffset = safeNumber(record.getBigUint64(48, true));
  if (
    entryCount === null ||
    directorySize === null ||
    directoryOffset === null
  ) {
    return fail('ZIP64 sizes beyond what can be addressed');
  }
  return { ok: true, entryCount, directorySize, directoryOffset };
}

function parseEntries(
  directory: Uint8Array,
  declaredCount: number,
  maxEntries: number,
): ZipDirectory {
  const data = view(directory, 0);
  const entries: ZipEntry[] = [];
  let at = 0;
  while (at < directory.length) {
    if (entries.length >= maxEntries) {
      return fail(`more than ${maxEntries} entries`);
    }
    if (
      at + CENTRAL_HEADER_SIZE > directory.length ||
      data.getUint32(at, true) !== CENTRAL_HEADER
    ) {
      return fail(`a damaged central directory entry at byte ${at}`);
    }
    const flags = data.getUint16(at + 8, true);
    const nameLength = data.getUint16(at + 28, true);
    const extraLength = data.getUint16(at + 30, true);
    const commentLength = data.getUint16(at + 32, true);
    const nameStart = at + CENTRAL_HEADER_SIZE;
    const next = nameStart + nameLength + extraLength + commentLength;
    if (next > directory.length) {
      return fail(
        `a central directory entry running past its end at byte ${at}`,
      );
    }
    const nameBytes = directory.subarray(nameStart, nameStart + nameLength);
    entries.push({
      name: new TextDecoder(flags & UTF8_FLAG ? 'utf-8' : 'latin1').decode(
        nameBytes,
      ),
      compressedSize: data.getUint32(at + 20, true),
      uncompressedSize: data.getUint32(at + 24, true),
    });
    at = next;
  }
  if (entries.length !== declaredCount) {
    return fail(
      `the central directory lists ${entries.length} entries, the end record ${declaredCount}`,
    );
  }
  return { ok: true, entries };
}

function view(bytes: Uint8Array, offset: number): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset + offset);
}

function safeNumber(value: bigint): number | null {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

function fail(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}
