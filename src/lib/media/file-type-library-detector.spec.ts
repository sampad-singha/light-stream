import type { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import type { Env } from '../../config/env.schema.js';
import {
  buildZip,
  officeFile,
  zipBomb,
} from '../../../test/support/zip-builder.js';
import { FileTypeLibraryDetector } from './file-type-library-detector.js';
import { memorySource } from '../../../test/support/memory-byte-source.js';

const HEAD = 64 * 1024;
const config = {
  get: (key: string) =>
    ({
      VALIDATION_HEAD_SIZE: HEAD,
      VALIDATION_ZIP_MAX_DIRECTORY_SIZE: 1024 * 1024,
      VALIDATION_ZIP_MAX_ENTRIES: 1000,
    })[key],
} as unknown as ConfigService<Env, true>;
const detector = new FileTypeLibraryDetector(config);
const OFFICE = 'application/vnd.openxmlformats-officedocument';

const detect = (data: Uint8Array, declared = 'application/octet-stream') =>
  detector.detect(memorySource(data), { declaredContentType: declared });

/** A Windows executable: "MZ", then a PE header, then padding. */
const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 0x90)]);
const pdf = Buffer.from(
  '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
);

describe('FileTypeLibraryDetector', () => {
  it.each([
    ['a PDF', pdf, 'application/pdf', 'pdf'],
    ['an executable', exe, 'application/x-msdownload', 'exe'],
  ])('recognises %s by its signature', async (_name, data, mime, extension) => {
    await expect(detect(data)).resolves.toEqual({
      status: 'known',
      mime,
      extension,
      macroEnabled: false,
    });
  });

  it('recognises images by their signature, whatever was declared', async () => {
    const png = await sharp({
      create: { width: 4, height: 4, channels: 3, background: '#f00' },
    })
      .png()
      .toBuffer();
    const jpeg = await sharp(png).jpeg().toBuffer();

    await expect(detect(png, 'image/jpeg')).resolves.toMatchObject({
      mime: 'image/png',
    });
    await expect(detect(jpeg, 'image/png')).resolves.toMatchObject({
      mime: 'image/jpeg',
    });
  });

  it.each([
    ['docx', `${OFFICE}.wordprocessingml.document`],
    ['pptx', `${OFFICE}.presentationml.presentation`],
    ['xlsx', `${OFFICE}.spreadsheetml.sheet`],
  ] as const)(
    'recognises %s from its central directory',
    async (kind, mime) => {
      await expect(detect(officeFile(kind))).resolves.toEqual({
        status: 'known',
        mime,
        extension: kind,
        macroEnabled: false,
      });
    },
  );

  it('flags an Office file carrying VBA macros', async () => {
    await expect(
      detect(officeFile('docx', { macros: true })),
    ).resolves.toMatchObject({
      mime: `${OFFICE}.wordprocessingml.document`,
      macroEnabled: true,
    });
    await expect(
      detect(officeFile('pptx', { macros: true })),
    ).resolves.toMatchObject({
      macroEnabled: true,
    });
  });

  it('tells plain ZIPs from Java archives, and ignores macros inside plain archives', async () => {
    await expect(
      detect(buildZip([{ name: 'slides/vbaProject.bin', data: 'x' }])),
    ).resolves.toEqual({
      status: 'known',
      mime: 'application/zip',
      extension: 'zip',
      macroEnabled: false,
    });
    await expect(
      detect(
        buildZip([{ name: 'META-INF/MANIFEST.MF', data: 'Main-Class: X' }]),
      ),
    ).resolves.toMatchObject({ mime: 'application/java-archive' });
  });

  it('reads a zip bomb without inflating anything', async () => {
    const bomb = zipBomb(16, 16);
    const source = memorySource(bomb);

    const result = await detector.detect(source, {
      declaredContentType: 'application/zip',
    });

    expect(result).toMatchObject({ status: 'known', mime: 'application/zip' });
    expect(source.bytesRead).toBeLessThan(HEAD + 0xffff + 2000);
  });

  it('reports a ZIP without a readable directory as corrupt', async () => {
    const zip = officeFile('docx');

    await expect(
      detect(zip.subarray(0, zip.length - 40)),
    ).resolves.toMatchObject({
      status: 'corrupt',
      reason: expect.stringContaining('end-of-central-directory'),
    });
  });

  it('reads only the head of a large file', async () => {
    const big = Buffer.concat([pdf, Buffer.alloc(5 * 1024 * 1024)]);
    const source = memorySource(big);

    await detector.detect(source, { declaredContentType: 'application/pdf' });

    expect(source.bytesRead).toBe(HEAD);
  });

  describe('text, which has no signature', () => {
    const csv = Buffer.from('name,score\nAda,10\n');

    it.each([
      ['CSV declared as CSV', csv, 'text/csv', 'text/csv'],
      [
        'CSV declared as anything else',
        csv,
        'application/vnd.ms-excel',
        'text/plain',
      ],
      [
        'JSON declared as JSON',
        Buffer.from(' {"a":1}'),
        'application/json',
        'application/json',
      ],
      [
        'text declared as JSON',
        Buffer.from('not json'),
        'application/json',
        'text/plain',
      ],
      [
        'text declared as PDF',
        Buffer.from('hello'),
        'application/pdf',
        'text/plain',
      ],
      ['text with parameters', csv, 'text/csv; charset=utf-8', 'text/csv'],
    ])('reads %s as %s', async (_name, data, declared, mime) => {
      await expect(detect(data, declared)).resolves.toMatchObject({
        status: 'known',
        mime,
      });
    });
  });

  it.each([
    ['binary noise', Buffer.from([0x00, 0x13, 0x37, 0x00, 0xff, 0x10, 0x00])],
    ['an empty file', Buffer.alloc(0)],
  ])('reports %s as unknown', async (_name, data) => {
    await expect(detect(data)).resolves.toEqual({ status: 'unknown' });
  });
});
