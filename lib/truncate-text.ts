/** Bound UTF-16 length without leaving an unmatched high surrogate at the cut. */
export function truncateText(text: string, maxLength: number): string {
  const truncated = text.slice(0, maxLength);
  const lastCodeUnit = truncated.charCodeAt(truncated.length - 1);
  return lastCodeUnit >= 0xD800 && lastCodeUnit <= 0xDBFF
    ? truncated.slice(0, -1)
    : truncated;
}

/** Keep the last `maxLength` UTF-16 units without leaving an unmatched low surrogate at the cut. */
export function truncateTextStart(text: string, maxLength: number): string {
  const truncated = text.slice(Math.max(0, text.length - maxLength));
  const firstCodeUnit = truncated.charCodeAt(0);
  return truncated.length < text.length && firstCodeUnit >= 0xDC00 && firstCodeUnit <= 0xDFFF
    ? truncated.slice(1)
    : truncated;
}
