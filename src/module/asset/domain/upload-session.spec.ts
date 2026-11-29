import {
  InvalidStateTransitionError,
  UploadExpiredError,
  UploadNotOpenError,
} from './errors.js';
import type { UploadPlan } from './upload-plan.js';
import { UploadSession } from './upload-session.js';

const AT = new Date('2026-01-01T00:00:00Z');
const EXPIRES = new Date('2026-01-02T00:00:00Z');
const MiB = 1024 ** 2;

function openSession(plan: UploadPlan = { mode: 'single' }): UploadSession {
  return UploadSession.open({
    id: 'upl_1',
    assetId: 'ast_1',
    objectKey: 'originals/ast_1/source',
    plan,
    expectedSizeBytes: 1024,
    expectedContentType: 'application/pdf',
    fileName: 'Week 1.pdf',
    createdBy: 'main-app',
    idempotencyKey: 'key-1',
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
      fileName: 'Week 1.pdf',
      partSizeBytes: null,
      partCount: null,
      storageUploadId: null,
      createdBy: 'main-app',
      idempotencyKey: 'key-1',
      expiresAt: EXPIRES,
      completedAt: null,
      createdAt: AT,
      updatedAt: AT,
    });
  });

  it('stores a multipart plan and gives it back', () => {
    const plan: UploadPlan = {
      mode: 'multipart',
      partSizeBytes: 64 * MiB,
      partCount: 3,
    };
    const session = openSession(plan);

    expect(session.mode).toBe('multipart');
    expect(session.plan).toEqual(plan);
    expect(session.toProps()).toMatchObject({
      partSizeBytes: 64 * MiB,
      partCount: 3,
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

  describe('assertOpenAt', () => {
    it('passes while open and before the TTL', () => {
      expect(() =>
        openSession().assertOpenAt(new Date(EXPIRES.getTime() - 1)),
      ).not.toThrow();
    });

    it('refuses once the TTL has passed, even before the sweeper ran', () => {
      expect(() => openSession().assertOpenAt(EXPIRES)).toThrow(
        UploadExpiredError,
      );
    });

    it('refuses an expired session as expired', () => {
      const session = openSession();
      session.expire(AT);

      expect(() => session.assertOpenAt(AT)).toThrow(UploadExpiredError);
    });

    it.each(['complete', 'abort'] as const)(
      'refuses a session after %s as not open',
      (action) => {
        const session = openSession();
        session[action](AT);

        expect(() => session.assertOpenAt(AT)).toThrow(UploadNotOpenError);
      },
    );
  });

  describe('matches', () => {
    const same = {
      fileName: 'Week 1.pdf',
      contentType: 'application/pdf',
      sizeBytes: 1024,
    };

    it('matches the request that opened it', () => {
      expect(openSession().matches(same)).toBe(true);
    });

    it.each([
      ['fileName', { fileName: 'Week 2.pdf' }],
      ['contentType', { contentType: 'image/png' }],
      ['sizeBytes', { sizeBytes: 1025 }],
    ])('does not match another %s', (_field, change) => {
      expect(openSession().matches({ ...same, ...change })).toBe(false);
    });
  });

  it('refuses to restore a multipart session without its part layout', () => {
    const session = UploadSession.restore({
      ...openSession().toProps(),
      mode: 'multipart',
    });

    expect(() => session.plan).toThrow(/no part layout/);
  });
});
