// What a Bark push is: its result, whether Bark refused it, a ping's fields, and Bark's AES-CBC.
import { createCipheriv } from 'node:crypto';
import type { Ping } from './types.ts';

// status: Bark's HTTP status, 0 when it didn't answer
export type Result = [ok: boolean, detail: string, status?: number];

// Bark knows the key but holds no Apple push token for it: the phone registered without one (notifications off).
export const NO_TOKEN = /device token invalid/i;

// Bark said no (a bad key, no push token): trying the same push again can't help.
export function refused(r: Result): boolean {
  const status = r[2] ?? 0;
  return !r[0] && status >= 400 && status < 500;
}

// Bark refused it for want of the phone's push token.
export function tokenless(r: Result): boolean {
  return refused(r) && NO_TOKEN.test(r[1]);
}

// What the Bark server says of a device key: known with a push token, known without one, or not known (or down).
export type KeyState = 'ok' | 'no-token' | 'unknown';

export function ping(fields: Partial<Ping> & Pick<Ping, 'person' | 'title' | 'body'>): Ping {
  return { subtitle: '', level: 'active', group: 'agents', kind: 'test', profile: '', url: '', ...fields };
}

// AES-CBC with PKCS7 padding, the key's length picking AES-128, -192 or -256 (Bark's own scheme).
export function aesCbc(key: Buffer, iv: Buffer, data: Buffer): Buffer {
  const cipher = createCipheriv(`aes-${key.length * 8}-cbc`, key, iv);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}
