// A new person's default handle and name, from their address.
import { HANDLE, localHandle } from '@agentlab/core/docket-model';

export function baseHandle(email: string): string {
  const name = localHandle(email);
  const handle = /^[a-z]/.test(name) ? name.slice(0, 26) : `p${name}`.slice(0, 26);
  return HANDLE.test(handle) ? handle : 'person';
}

export function nameOf(email: string): string {
  const local = email.split('@')[0] ?? email;
  return local.replace(/[._-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

// The first of `base`, base2, base3… nobody holds.
export function freeHandle(base: string, taken: ReadonlySet<string>): string {
  let handle = base;
  for (let n = 2; taken.has(handle); n++) handle = `${base}${n}`;
  return handle;
}
