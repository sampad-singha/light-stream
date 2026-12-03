import { extensionFor, withExtensionFor } from './file-extensions.js';

describe('file extensions for the detected type', () => {
  it.each([
    ['Week 1.pdf', 'application/pdf', 'Week 1.pdf'],
    [
      'notes.pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'notes.docx',
    ],
    ['photo.jpg', 'image/png', 'photo.png'],
    ['README', 'text/plain', 'README.txt'],
    ['.env', 'text/plain', '.env.txt'],
    ['C:\\docs\\a.b.csv', 'text/csv', 'a.b.csv'],
    ['data.bin', 'application/x-unknown', 'data.bin'],
  ])('%s as %s → %s', (name, type, expected) => {
    expect(withExtensionFor(name, type)).toBe(expected);
  });

  it('knows the allowed types', () => {
    expect(extensionFor('image/jpeg')).toBe('jpg');
    expect(extensionFor('video/mp4')).toBeNull();
  });
});
