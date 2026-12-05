import { downloadSessionRequestSchema } from './delivery-http.schemas.js';

const assetId = 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW';

describe('downloadSessionRequestSchema', () => {
  it.each([
    'notes.pdf',
    'Week 1 notes (final).docx',
    '講義ノート.pdf',
    'a'.repeat(255),
  ])('accepts the file name %j', (fileName) => {
    expect(
      downloadSessionRequestSchema.safeParse({ assetId, fileName }).success,
    ).toBe(true);
  });

  it.each([
    '',
    'a/b.pdf',
    'a\\b.pdf',
    'line\nbreak.pdf',
    'nul\u0000.pdf',
    'del\u007f.pdf',
    'a'.repeat(256),
  ])('refuses the file name %j', (fileName) => {
    expect(
      downloadSessionRequestSchema.safeParse({ assetId, fileName }).success,
    ).toBe(false);
  });
});
