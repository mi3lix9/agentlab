// A size as written ("96g", "512m", "1.5t", a bare number of bytes): the one pattern for what a person types, what the
// hub accepts and what agentctl reads.
export const SIZE_PATTERN = String.raw`\d+(?:\.\d+)?[kmgt]?b?`;
export const SIZE = new RegExp(`^${SIZE_PATTERN}$`, 'i');

const UNITS: Record<string, number> = { '': 1, k: 2 ** 10, m: 2 ** 20, g: 2 ** 30, t: 2 ** 40 };
const PARSED = /^(\d+(?:\.\d+)?)([kmgt]?)b?$/i;

// A size as bytes; undefined when it is not one.
export function sizeOf(text: unknown): number | undefined {
  if (typeof text !== 'string' && typeof text !== 'number') return undefined;
  const m = PARSED.exec(String(text).trim());
  if (!m) return undefined;
  return Math.floor(Number(m[1]) * (UNITS[(m[2] ?? '').toLowerCase()] ?? 1));
}

// Bytes as a number of gigabytes, the number alone: the caller adds its label. 'binary' is 2^30 bytes (GiB, what disks
// and the storage budget count), 'decimal' is 1e9 (what a disk's box says).
export type ByteBase = 'binary' | 'decimal';

export const GIB = 2 ** 30;

export function gigabytes(bytes: number, digits = 1, base: ByteBase = 'binary'): string {
  return (bytes / (base === 'binary' ? GIB : 1e9)).toFixed(digits);
}

/** Decimal bytes in the unit that fits: "820 kB", "9.5 MB", "47 MB", "1.20 GB". */
export function bytesText(bytes: number): string {
  if (bytes < 1e6) return `${Math.round(bytes / 1e3)} kB`;
  if (bytes < 1e9) return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
  return `${gigabytes(bytes, 2, 'decimal')} GB`;
}
