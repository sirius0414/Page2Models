const encoder = new TextEncoder();

export function utf8Bytes(text: string): number { return encoder.encode(text).byteLength; }

/** Return an original-text prefix at a complete Unicode code point boundary. */
export function utf8Prefix(text: string, maxBytes: number): string {
  let used = 0, end = 0;
  for (const point of text) {
    const bytes = utf8Bytes(point);
    if (used + bytes > maxBytes) break;
    used += bytes; end += point.length;
  }
  return text.slice(0, end);
}

export function splitsCodePoint(text: string, offset: number): boolean {
  return offset > 0 && offset < text.length && /[\ud800-\udbff]/.test(text[offset - 1]!) && /[\udc00-\udfff]/.test(text[offset]!);
}
