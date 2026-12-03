import { parseDuration } from './duration.js';

describe('parseDuration', () => {
  it.each([
    ['500ms', 500],
    ['30s', 30_000],
    ['10m', 600_000],
    ['2h', 7_200_000],
    ['14d', 14 * 86_400_000],
    [' 15 m ', 900_000],
  ])('parses %s', (input, ms) => {
    expect(parseDuration(input)).toBe(ms);
  });

  it.each([
    '',
    '30',
    '0s',
    '1.5h',
    '-1s',
    's',
    '2H',
    '30sec',
    '9999999999999d',
  ])('refuses %j', (input) => {
    expect(parseDuration(input)).toBeNull();
  });
});
