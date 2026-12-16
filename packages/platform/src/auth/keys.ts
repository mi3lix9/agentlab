// Comparing a key someone gave with the one kept, in constant time.
import { timingSafeEqual } from 'node:crypto';

// Whether `given` is `want`; an empty `want` (no key set) matches nothing.
export function sameKey(given: string | Uint8Array, want: string | Uint8Array): boolean {
  const a = typeof given === 'string' ? Buffer.from(given) : given;
  const b = typeof want === 'string' ? Buffer.from(want) : want;
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

// Whether an Authorization header carries `key` as its bearer; no key matches nothing.
export function bearerIs(authorization: string, key: string): boolean {
  return key.length > 0 && sameKey(authorization, `Bearer ${key}`);
}
