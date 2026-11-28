import { InvalidStateTransitionError } from './errors.js';
import { UploadSession } from './upload-session.js';

const AT = new Date('2026-01-01T00:00:00Z');
const EXPIRES = new Date('2026-01-02T00:00:00Z');

function openSession(): UploadSession {
  return UploadSession.open({
    id: 'upl_1',
    assetId: 'ast_1',
    mode: 'single',
    objectKey: 'originals/ast_1/source',
    expectedSizeBytes: 1024,
    expectedContentType: 'application/pdf',
    expiresAt: EXPIRES,
    at: AT,
  });
}

describe('UploadSession', () => {
  it('opens in state open with exactly its declared fields', () => {
    expect(openSession().toProps()).toEqual({
      id: 'upl_1',
      assetId: 'ast_1',
      mode: 'single',
      state: 'open',
      objectKey: 'originals/ast_1/source',
      expectedSizeBytes: 1024,
      expectedContentType: 'application/pdf',
      expiresAt: EXPIRES,
      completedAt: null,
      createdAt: AT,
      updatedAt: AT,
    });
  });

  it.each(['complete', 'expire', 'abort'] as const)(
    'can %s an open session once',
    (action) => {
      const session = openSession();

      session[action](AT);

      expect(session.state).not.toBe('open');
      expect(() => session.complete(AT)).toThrow(InvalidStateTransitionError);
      expect(() => session.expire(AT)).toThrow(InvalidStateTransitionError);
    },
  );

  it('records completedAt on completion', () => {
    const session = openSession();

    session.complete(EXPIRES);

    expect(session.toProps().completedAt).toEqual(EXPIRES);
  });

  it('is expired at or after expiresAt', () => {
    const session = openSession();

    expect(session.isExpiredAt(new Date(EXPIRES.getTime() - 1))).toBe(false);
    expect(session.isExpiredAt(EXPIRES)).toBe(true);
  });
});
