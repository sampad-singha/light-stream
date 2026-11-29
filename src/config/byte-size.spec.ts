import { parseByteSize } from './byte-size.js';

describe('parseByteSize', () => {
  it.each([
    ['1048576', 1024 ** 2],
    ['512B', 512],
    ['4KiB', 4096],
    ['64MiB', 64 * 1024 ** 2],
    ['20GiB', 20 * 1024 ** 3],
    ['1TiB', 1024 ** 4],
    [' 64 MiB ', 64 * 1024 ** 2],
  ])('parses %s', (input, bytes) => {
    expect(parseByteSize(input)).toBe(bytes);
  });

  it.each([
    '',
    '0',
    '0MiB',
    '64MB',
    '1.5GiB',
    '-1',
    'MiB',
    '64mib',
    '9999999TiB',
  ])('refuses %j', (input) => {
    expect(parseByteSize(input)).toBeNull();
  });
});
