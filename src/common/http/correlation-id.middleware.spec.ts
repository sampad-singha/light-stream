import { acceptCorrelationId } from './correlation-id.middleware.js';

describe('acceptCorrelationId', () => {
  it.each([
    'main-trace-123',
    'a.b:c_d-E',
    '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    'x'.repeat(128),
  ])('accepts %s', (value) => {
    expect(acceptCorrelationId(value)).toBe(value);
  });

  it.each([
    ['empty', ''],
    ['too long', 'x'.repeat(129)],
    ['a newline (log injection)', 'abc\ninjected'],
    ['spaces', 'a b'],
    ['a non-string', 42],
    ['missing', undefined],
  ])('replaces %s', (_case, value) => {
    expect(acceptCorrelationId(value)).toBeUndefined();
  });
});
