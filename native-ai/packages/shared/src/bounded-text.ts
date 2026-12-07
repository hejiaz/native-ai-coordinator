/** `value` cut to at most `maxBytes` of UTF-8 at a character boundary, ending in a marker when it was cut. */
export function boundedText(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= maxBytes) return value;
  const suffix = '…[truncated]';
  const available = maxBytes - Buffer.byteLength(suffix, 'utf8');
  for (let end = available; end > available - 4; end -= 1) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end)) + suffix;
    } catch { /* shrink to the previous UTF-8 boundary */ }
  }
  return suffix;
}

/** The largest length at which `lengths`, each cut to it, total at most `budget`; never below `min`. */
export function sharedLength(budget: number, lengths: readonly number[], min: number): number {
  const sorted = [...lengths].sort((left, right) => left - right);
  for (const [index, length] of sorted.entries()) {
    const share = Math.floor(budget / (sorted.length - index));
    if (length > share) return Math.max(share, min);
    budget -= length;
  }
  return Infinity;
}
