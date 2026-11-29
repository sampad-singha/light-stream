import {
  checkStoredParts,
  expectedPartSize,
  planUpload,
  type StoredPart,
  type UploadPlan,
} from './upload-plan.js';

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const defaults = { multipartThresholdBytes: 64 * MiB, partSizeBytes: 64 * MiB };

describe('planUpload', () => {
  it.each([1, 64 * MiB])(
    'uses one PUT for %s bytes (up to the threshold)',
    (size) => {
      expect(planUpload(size, defaults)).toEqual({ mode: 'single' });
    },
  );

  it('switches to multipart one byte over the threshold', () => {
    expect(planUpload(64 * MiB + 1, defaults)).toEqual({
      mode: 'multipart',
      partSizeBytes: 64 * MiB,
      partCount: 2,
    });
  });

  it('needs 320 parts for the 20 GiB video limit', () => {
    expect(planUpload(20 * GiB, defaults)).toMatchObject({ partCount: 320 });
  });

  it('follows the configured threshold and part size', () => {
    expect(
      planUpload(11 * MiB, {
        multipartThresholdBytes: 5 * MiB,
        partSizeBytes: 5 * MiB,
      }),
    ).toEqual({ mode: 'multipart', partSizeBytes: 5 * MiB, partCount: 3 });
  });
});

describe('expectedPartSize', () => {
  const plan = { mode: 'multipart', partSizeBytes: 10, partCount: 3 } as const;

  it('is the part size for every part but the last, which holds the rest', () => {
    expect([1, 2, 3].map((n) => expectedPartSize(plan, 25, n))).toEqual([
      10, 10, 5,
    ]);
  });

  it('is a full part when the size divides evenly', () => {
    expect(expectedPartSize(plan, 30, 3)).toBe(10);
  });
});

describe('checkStoredParts', () => {
  const plan: Extract<UploadPlan, { mode: 'multipart' }> = {
    mode: 'multipart',
    partSizeBytes: 10,
    partCount: 3,
  };
  const part = (partNumber: number, sizeBytes: number): StoredPart => ({
    partNumber,
    etag: `etag-${partNumber}`,
    sizeBytes,
  });

  it('is complete with parts 1…partCount at their planned sizes', () => {
    const stored = [part(3, 5), part(1, 10), part(2, 10)];

    expect(checkStoredParts(plan, 25, stored)).toEqual({
      kind: 'complete',
      parts: [part(1, 10), part(2, 10), part(3, 5)],
    });
  });

  it('lists the missing parts', () => {
    expect(checkStoredParts(plan, 25, [part(2, 10)])).toEqual({
      kind: 'incomplete',
      missingPartNumbers: [1, 3],
    });
  });

  it('treats no parts as all missing', () => {
    expect(checkStoredParts(plan, 25, [])).toEqual({
      kind: 'incomplete',
      missingPartNumbers: [1, 2, 3],
    });
  });

  it('reports the first part whose size is off', () => {
    expect(
      checkStoredParts(plan, 25, [part(1, 10), part(2, 9), part(3, 6)]),
    ).toEqual({
      kind: 'size_mismatch',
      partNumber: 2,
      expectedBytes: 10,
      actualBytes: 9,
    });
  });

  it('catches a last part larger than the declared size allows', () => {
    expect(
      checkStoredParts(plan, 25, [part(1, 10), part(2, 10), part(3, 10)]),
    ).toMatchObject({ kind: 'size_mismatch', partNumber: 3, actualBytes: 10 });
  });

  it('ignores parts above partCount, which completion leaves out', () => {
    const verdict = checkStoredParts(plan, 25, [
      part(1, 10),
      part(2, 10),
      part(3, 5),
      part(4, 999),
    ]);

    expect(verdict).toEqual({
      kind: 'complete',
      parts: [part(1, 10), part(2, 10), part(3, 5)],
    });
  });
});
