import { crc32, deflateRawSync } from 'node:zlib';

/** One entry: plain data (stored or deflated), or ready-made deflated bytes. */
export type ZipEntryInput =
  | { name: string; data: Uint8Array | string; deflate?: boolean }
  | {
      name: string;
      /** Raw deflate stream, with the size and CRC of what it inflates to. */
      deflated: Uint8Array;
      uncompressedSize: number;
      crc: number;
    };

/**
 * A minimal ZIP writer for test fixtures (DOCX, PPTX, XLSX, macro documents, zip bombs).
 * UTF-8 names, no ZIP64, no encryption: enough to exercise the central-directory reader.
 */
export function buildZip(
  entries: readonly ZipEntryInput[],
  options: { comment?: string; prefix?: Uint8Array } = {},
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = options.prefix?.length ?? 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    let method: number;
    let body: Buffer;
    let size: number;
    let crc: number;
    if ('deflated' in entry) {
      method = 8;
      body = Buffer.from(entry.deflated);
      size = entry.uncompressedSize;
      crc = entry.crc;
    } else {
      const raw = Buffer.from(entry.data);
      size = raw.length;
      crc = crc32(raw);
      method = entry.deflate ? 8 : 0;
      body = entry.deflate ? deflateRawSync(raw) : raw;
    }

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size >>> 0, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(size >>> 0, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + body.length;
  }

  const directory = Buffer.concat(centrals);
  const comment = Buffer.from(options.comment ?? '', 'utf8');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([
    options.prefix ?? Buffer.alloc(0),
    ...locals,
    directory,
    end,
    comment,
  ]);
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`;

/** The smallest OOXML package the detector recognises: content types plus the main part. */
export function officeFile(
  kind: 'docx' | 'pptx' | 'xlsx',
  options: { macros?: boolean } = {},
): Buffer {
  const main = {
    docx: 'word/document.xml',
    pptx: 'ppt/presentation.xml',
    xlsx: 'xl/workbook.xml',
  }[kind];
  const folder = main.split('/')[0]!;
  return buildZip([
    { name: '[Content_Types].xml', data: CONTENT_TYPES, deflate: true },
    { name: '_rels/.rels', data: '<Relationships/>', deflate: true },
    { name: main, data: '<root/>', deflate: true },
    ...(options.macros
      ? [{ name: `${folder}/vbaProject.bin`, data: Buffer.alloc(512, 7) }]
      : []),
  ]);
}

/**
 * A zip bomb: `entries` × `entryMiB` MiB of zeros, deflated once and reused, so it is about
 * 1 KiB per MiB on disk (16 × 64 MiB ≈ 1 GiB inflated in ~1 MiB).
 */
export function zipBomb(entries = 16, entryMiB = 64): Buffer {
  const zeros = Buffer.alloc(entryMiB * 1024 * 1024);
  const deflated = deflateRawSync(zeros, { level: 9 });
  const crc = crc32(zeros);
  return buildZip(
    Array.from({ length: entries }, (_, i) => ({
      name: `bomb/${i}.bin`,
      deflated,
      uncompressedSize: zeros.length,
      crc,
    })),
  );
}
