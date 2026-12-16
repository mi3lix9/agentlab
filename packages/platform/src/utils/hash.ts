import { createHash } from 'node:crypto';

// The SHA-256 of some bytes or text, as hex; `length` keeps only its first characters.
export function sha256Hex(data: string | Uint8Array, length?: number): string {
  const hex = createHash('sha256').update(data).digest('hex');
  return length === undefined ? hex : hex.slice(0, length);
}
