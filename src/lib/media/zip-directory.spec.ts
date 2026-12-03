import { memorySource } from '../../../test/support/memory-byte-source.js';
import { buildZip, zipBomb } from '../../../test/support/zip-builder.js';
import { readZipDirectory, type ZipLimits } from './zip-directory.js';

const LIMITS: ZipLimits = { maxDirectoryBytes: 1024 * 1024, maxEntries: 1000 };

/** The same archive, with its end record pointing to a ZIP64 end record instead. */
function asZip64(zip: Buffer): Buffer {
  const eocdAt = zip.length - 22;
  const entries = zip.readUInt16LE(eocdAt + 10);
  const cdSize = zip.readUInt32LE(eocdAt + 12);
  const cdOffset = zip.readUInt32LE(eocdAt + 16);
  const record = Buffer.alloc(56);
  record.writeUInt32LE(0x06064b50, 0);
  record.writeBigUInt64LE(44n, 4);
  record.writeBigUInt64LE(BigInt(entries), 24);
  record.writeBigUInt64LE(BigInt(entries), 32);
  record.writeBigUInt64LE(BigInt(cdSize), 40);
  record.writeBigUInt64LE(BigInt(cdOffset), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(BigInt(eocdAt), 8);
  const end = Buffer.from(zip.subarray(eocdAt));
  end.writeUInt16LE(0xffff, 8);
  end.writeUInt16LE(0xffff, 10);
  end.writeUInt32LE(0xffffffff, 12);
  end.writeUInt32LE(0xffffffff, 16);
  return Buffer.concat([zip.subarray(0, eocdAt), record, locator, end]);
}

describe('readZipDirectory', () => {
  const zip = buildZip([
    { name: '[Content_Types].xml', data: '<Types/>', deflate: true },
    { name: 'word/document.xml', data: 'x'.repeat(1000), deflate: true },
    { name: 'naïve/ünïcode.txt', data: 'hi' },
  ]);

  it('lists entry names and declared sizes', async () => {
    const result = await readZipDirectory(memorySource(zip), LIMITS);

    expect(result).toEqual({
      ok: true,
      entries: [
        expect.objectContaining({
          name: '[Content_Types].xml',
          uncompressedSize: 8,
        }),
        expect.objectContaining({
          name: 'word/document.xml',
          uncompressedSize: 1000,
        }),
        { name: 'naïve/ünïcode.txt', compressedSize: 2, uncompressedSize: 2 },
      ],
    });
  });

  it('finds the end record behind an archive comment', async () => {
    const commented = buildZip([{ name: 'a.txt', data: 'a' }], {
      comment: 'PK\u0005\u0006 looks like a signature but is a comment',
    });

    const result = await readZipDirectory(memorySource(commented), LIMITS);

    expect(result).toMatchObject({ ok: true, entries: [{ name: 'a.txt' }] });
  });

  it('reads ZIP64 end records', async () => {
    const result = await readZipDirectory(memorySource(asZip64(zip)), LIMITS);

    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.entries.map((e) => e.name)).toHaveLength(3);
  });

  it('accepts an empty archive', async () => {
    await expect(
      readZipDirectory(memorySource(buildZip([])), LIMITS),
    ).resolves.toEqual({ ok: true, entries: [] });
  });

  it('reads only the tail and the directory, so a zip bomb costs next to nothing', async () => {
    const bomb = zipBomb(16, 16); // 256 MiB inflated
    const source = memorySource(bomb);

    const result = await readZipDirectory(source, LIMITS);

    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.entries).toHaveLength(16);
    expect(
      result.ok &&
        result.entries.reduce((sum, e) => sum + e.uncompressedSize, 0),
    ).toBe(256 * 1024 * 1024);
    // The end record's search window plus the directory: never the entries' data.
    expect(source.bytesRead).toBeLessThan(22 + 0xffff + 2000);
  });

  it.each([
    [
      'too many entries',
      { ...LIMITS, maxEntries: 2 },
      /3 entries, over the limit of 2/,
    ],
    [
      'a directory too large',
      { ...LIMITS, maxDirectoryBytes: 50 },
      /over the 50-byte limit/,
    ],
  ])('refuses %s', async (_name, limits, reason) => {
    const result = await readZipDirectory(memorySource(zip), limits);

    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringMatching(reason),
    });
  });

  it.each([
    ['a file too small', Buffer.from('PK\u0003\u0004'), /too small/],
    [
      'a truncated archive',
      zip.subarray(0, zip.length - 30),
      /no end-of-central-directory/,
    ],
    [
      'a damaged directory entry',
      (() => {
        const copy = Buffer.from(zip);
        const cdOffset = copy.readUInt32LE(copy.length - 22 + 16);
        copy.writeUInt32LE(0xdeadbeef, cdOffset);
        return copy;
      })(),
      /damaged central directory entry/,
    ],
    [
      'an end record pointing past itself',
      (() => {
        const copy = Buffer.from(zip);
        copy.writeUInt32LE(copy.length, copy.length - 22 + 16);
        return copy;
      })(),
      /overlaps/,
    ],
  ])('reports %s as unreadable', async (_name, data, reason) => {
    const result = await readZipDirectory(memorySource(data), LIMITS);

    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringMatching(reason),
    });
  });
});
