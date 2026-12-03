import { DomainError } from '../errors/domain-error.js';
import { JobTimeoutError, isPermanentFailure } from './job-errors.js';

class Rejected extends DomainError {
  readonly code = 'TYPE_NOT_ALLOWED';
  readonly permanent = true;
}

describe('isPermanentFailure', () => {
  it('is true only for errors that declare permanent = true', () => {
    expect(isPermanentFailure(new Rejected('no'))).toBe(true);
    expect(isPermanentFailure({ permanent: true })).toBe(true);
  });

  it.each([
    ['a timeout', new JobTimeoutError(1000)],
    ['a plain error', new Error('ECONNRESET')],
    ['a string', 'boom'],
    ['null', null],
    ['permanent: "yes"', { permanent: 'yes' }],
  ])('treats %s as transient', (_name, error) => {
    expect(isPermanentFailure(error)).toBe(false);
  });
});
