import { firstSignificantChar, looksLikeText } from './text-sniff.js';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('looksLikeText', () => {
  it.each([
    ['plain text', 'Hello, world.\nSecond line\r\n'],
    ['CSV', 'name,score\nAda,10\n"Smith, J",9\n'],
    ['JSON', '{"a": [1, 2, 3]}'],
    ['tabs and form feeds', 'a\tb\fc'],
    ['UTF-8 beyond ASCII', 'Grüße, 東京, emoji 🎉'],
  ])('accepts %s', (_name, text) => {
    expect(looksLikeText(bytes(text), false)).toBe(true);
  });

  it('accepts a UTF-8 byte-order mark', () => {
    expect(looksLikeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]), false)).toBe(
      true,
    );
  });

  it('accepts UTF-16 with a byte-order mark', () => {
    const le = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('a,b\n', 'utf16le'),
    ]);
    expect(looksLikeText(le, false)).toBe(true);
  });

  it('accepts a head cut in the middle of a character, only when truncated', () => {
    const cut = bytes('naïve').subarray(0, 3); // "na" + the first byte of "ï"
    expect(looksLikeText(cut, true)).toBe(true);
    expect(looksLikeText(cut, false)).toBe(false);
  });

  it.each([
    ['empty', new Uint8Array(0)],
    ['a NUL byte', bytes('abc\u0000def')],
    ['control characters', bytes('abc\u0001\u0002')],
    ['DEL', bytes('abc\u007f')],
    ['invalid UTF-8', new Uint8Array([0x61, 0xff, 0xfe, 0x62])],
    ['an executable header', new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03])],
  ])('refuses %s', (_name, data) => {
    expect(looksLikeText(data, false)).toBe(false);
  });
});

describe('firstSignificantChar', () => {
  it('skips whitespace and a byte-order mark', () => {
    expect(
      firstSignificantChar(
        new Uint8Array([0xef, 0xbb, 0xbf, 0x20, 0x0a, 0x7b]),
        false,
      ),
    ).toBe('{');
    expect(firstSignificantChar(bytes('   '), false)).toBe('');
  });
});
