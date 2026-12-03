/**
 * Whether bytes look like text: valid UTF-8 (or UTF-16 with a byte-order mark), no NUL, no
 * control characters other than tab, line feed, form feed and carriage return. `truncated`:
 * the bytes are only the head of the file, so the last character may be cut in half.
 */
export function looksLikeText(bytes: Uint8Array, truncated: boolean): boolean {
  if (bytes.length === 0) return false;
  const text = decode(bytes, truncated);
  if (text === null) return false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0c && c !== 0x0d) {
      return false;
    }
    if (c === 0x7f) return false;
  }
  return true;
}

/** The first character that isn't whitespace (`\s` covers the byte-order mark too), or `''`. */
export function firstSignificantChar(
  bytes: Uint8Array,
  truncated: boolean,
): string {
  const text = decode(bytes, truncated) ?? '';
  return /\S/u.exec(text)?.[0] ?? '';
}

function decode(bytes: Uint8Array, truncated: boolean): string | null {
  const [encoding, start] =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? (['utf-16le', 2] as const)
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? (['utf-16be', 2] as const)
        : (['utf-8', 0] as const);
  const body = bytes.subarray(start);
  if (encoding === 'utf-8' && body.includes(0)) return null;
  // A head cut mid-character: drop up to 3 trailing bytes (one UTF-8 sequence, or one
  // UTF-16 code unit and a half) before giving up.
  const cuts = truncated ? [0, 1, 2, 3] : [0];
  for (const cut of cuts) {
    if (cut >= body.length) break;
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(
        body.subarray(0, body.length - cut),
      );
    } catch {
      continue;
    }
  }
  return null;
}
