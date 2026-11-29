import { ContentTypeNotAllowedError, UploadTooLargeError } from './errors.js';
import {
  assertUploadAllowed,
  contentTypeMatches,
  normalizeContentType,
  type UploadPolicy,
} from './upload-policy.js';

const MiB = 1024 ** 2;
const PDF = 'application/pdf';
const DOCX =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const documents: UploadPolicy = {
  maxSizeBytes: 200 * MiB,
  allowedContentTypes: [PDF, DOCX],
};

describe('normalizeContentType', () => {
  it('lowercases and drops parameters', () => {
    expect(normalizeContentType(' Video/MP4; codecs="avc1" ')).toBe(
      'video/mp4',
    );
  });
});

describe('contentTypeMatches', () => {
  it.each([
    ['video/*', 'video/mp4', true],
    ['video/*', 'video/quicktime', true],
    ['video/*', 'audio/mp4', false],
    ['video/*', 'videox/mp4', false],
    ['*/*', 'application/x-anything', true],
    [PDF, PDF, true],
    [PDF, 'application/pdfx', false],
  ])('%s against %s: %s', (pattern, type, expected) => {
    expect(contentTypeMatches(pattern, type)).toBe(expected);
  });
});

describe('assertUploadAllowed', () => {
  it('accepts an allowed type up to the size limit', () => {
    expect(() =>
      assertUploadAllowed('document', documents, {
        contentType: 'Application/PDF',
        sizeBytes: 200 * MiB,
      }),
    ).not.toThrow();
  });

  it('refuses one byte over the limit, saying what the limit is', () => {
    const attempt = () =>
      assertUploadAllowed('document', documents, {
        contentType: PDF,
        sizeBytes: 200 * MiB + 1,
      });

    expect(attempt).toThrow(UploadTooLargeError);
    try {
      attempt();
    } catch (error) {
      expect((error as UploadTooLargeError).details).toEqual({
        assetType: 'document',
        sizeBytes: 200 * MiB + 1,
        maxSizeBytes: 200 * MiB,
      });
    }
  });

  it('refuses a type the policy does not list, saying which are allowed', () => {
    const attempt = () =>
      assertUploadAllowed('document', documents, {
        contentType: 'application/x-msdownload',
        sizeBytes: 10,
      });

    expect(attempt).toThrow(ContentTypeNotAllowedError);
    try {
      attempt();
    } catch (error) {
      expect((error as ContentTypeNotAllowedError).details).toMatchObject({
        contentType: 'application/x-msdownload',
        allowedContentTypes: [PDF, DOCX],
      });
    }
  });

  it('checks the type before the size', () => {
    expect(() =>
      assertUploadAllowed('document', documents, {
        contentType: 'image/png',
        sizeBytes: 10 * 200 * MiB,
      }),
    ).toThrow(ContentTypeNotAllowedError);
  });
});
