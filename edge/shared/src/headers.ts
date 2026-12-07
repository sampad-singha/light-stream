/**
 * Per-request response headers, always added AFTER the cache lookup, never stored in the
 * cached object (ADR 023 §5–7): CORS and Content-Disposition.
 */

/** CORS for an allowed origin; nothing for any other (the browser then blocks the read). */
export function corsHeaders(
  origin: string | null,
  allowed: ReadonlySet<string>,
): Record<string, string> {
  if (!origin || !allowed.has(origin)) return { Vary: 'Origin' };
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range',
    Vary: 'Origin',
  };
}

/** The answer to a CORS preflight: GET and HEAD, with a Range header, no credentials. */
export function preflight(
  origin: string | null,
  allowed: ReadonlySet<string>,
): Response {
  if (!origin || !allowed.has(origin)) {
    return new Response(null, { status: 403, headers: { Vary: 'Origin' } });
  }
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    },
  });
}

const MAX_NAME_LENGTH = 200;

/**
 * `attachment` with the given name (RFC 6266): an ASCII `filename` fallback and the exact
 * name as UTF-8 in `filename*` (RFC 8187), so non-English names survive.
 */
export function attachmentDisposition(fileName: string): string {
  const name = sanitizeFileName(fileName);
  return `attachment; filename="${asciiFallback(name)}"; filename*=UTF-8''${encodeRfc8187(name)}`;
}

/** No paths, control characters or surrounding dots and spaces; at most 200 characters. */
export function sanitizeFileName(fileName: string): string {
  // By code point on purpose (a character is never cut in two), and control characters are
  // exactly what this removes.
  // oxlint-disable-next-line typescript/no-misused-spread
  const cleaned = [...fileName.normalize('NFC')]
    // oxlint-disable-next-line no-control-regex
    .map((ch) => (/[\u0000-\u001f\u007f-\u009f/\\]/.test(ch) ? '_' : ch))
    .join('')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  // oxlint-disable-next-line typescript/no-misused-spread
  const limited = [...cleaned].slice(0, MAX_NAME_LENGTH).join('').trim();
  return limited || 'download';
}

function asciiFallback(name: string): string {
  const ascii = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\%]/g, '_');
  return ascii.replace(/^_+(?=\.)/, 'download') || 'download';
}

function encodeRfc8187(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
