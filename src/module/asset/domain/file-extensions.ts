/**
 * The extension a delivered file gets for its real type (Task 8), so a download named
 * `notes.pdf` that is really a DOCX is served as `notes.docx`. Types not listed keep the
 * name they were uploaded with.
 */
const EXTENSIONS: Readonly<Record<string, string>> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation':
    'pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/zip': 'zip',
  'application/json': 'json',
  'text/csv': 'csv',
  'text/plain': 'txt',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};

export function extensionFor(contentType: string): string | null {
  return EXTENSIONS[contentType] ?? null;
}

/** `Week 1.pdf` as a `docx` → `Week 1.docx`; unchanged when the type has no known extension. */
export function withExtensionFor(
  fileName: string,
  contentType: string,
): string {
  const extension = extensionFor(contentType);
  if (!extension) return fileName;
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return `${stem}.${extension}`;
}
