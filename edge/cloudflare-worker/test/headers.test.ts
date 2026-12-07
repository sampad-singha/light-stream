import { describe, expect, it } from 'vitest';
import { attachmentDisposition, sanitizeFileName } from '../../shared/src/headers.js';
import { parseRange } from '../src/index.js';

describe('Content-Disposition (RFC 6266, filename* in UTF-8)', () => {
  it.each([
    [
      'notes.pdf',
      `attachment; filename="notes.pdf"; filename*=UTF-8''notes.pdf`,
    ],
    [
      'Week 1 notes.pdf',
      `attachment; filename="Week 1 notes.pdf"; filename*=UTF-8''Week%201%20notes.pdf`,
    ],
    [
      '講義ノート.pdf',
      `attachment; filename="download.pdf"; filename*=UTF-8''%E8%AC%9B%E7%BE%A9%E3%83%8E%E3%83%BC%E3%83%88.pdf`,
    ],
    [
      'résumé (final).docx',
      `attachment; filename="resume (final).docx"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%28final%29.docx`,
    ],
    [
      'quote"and\\slash.txt',
      `attachment; filename="quote_and_slash.txt"; filename*=UTF-8''quote%22and_slash.txt`,
    ],
    [
      '100%.csv',
      `attachment; filename="100_.csv"; filename*=UTF-8''100%25.csv`,
    ],
  ])('%s', (name, expected) => {
    expect(attachmentDisposition(name)).toBe(expected);
  });

  it.each([
    ['../../etc/passwd', '_.._etc_passwd'],
    ['a\u0000b\r\nc.txt', 'a_b__c.txt'],
    ['  spaced   out  .pdf ', 'spaced out .pdf'],
    ['   ', 'download'],
    ['...', 'download'],
    ['x'.repeat(300), 'x'.repeat(200)],
  ])('sanitizes %j', (input, expected) => {
    expect(sanitizeFileName(input)).toBe(expected);
  });
});

describe('parseRange', () => {
  it.each([
    ['bytes=0-99', { offset: 0, end: 99 }],
    ['bytes=100-', { offset: 100 }],
    ['bytes=-50', { suffix: 50 }],
  ])('%s', (header, expected) => {
    expect(parseRange(header)).toEqual(expected);
  });

  it.each(['bytes=5-1', 'bytes=-', 'items=0-1', 'bytes=0-1,5-6', 'bytes=a-b'])(
    'ignores %s',
    (header) => {
      expect(parseRange(header)).toBeNull();
    },
  );
});
