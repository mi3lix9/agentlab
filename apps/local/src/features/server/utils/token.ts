// Every request carries the token as `Authorization: Bearer <token>`; it is compared in constant time.
import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (text: string) => createHash('sha256').update(text).digest();

export function tokenMatches(header: string | null, token: string): boolean {
  if (!header || !token) return false;
  const given = /^Bearer\s+(\S+)\s*$/i.exec(header)?.[1] ?? '';
  // digests first: equal lengths, so the compare's time says nothing about the token's length either
  return timingSafeEqual(digest(given), digest(token));
}
