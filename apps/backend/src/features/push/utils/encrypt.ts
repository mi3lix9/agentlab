// A web push's payload, encrypted as RFC 8291 says, and a key's raw public point.
import { createECDH, createCipheriv, hkdfSync, randomBytes, type KeyObject } from 'node:crypto';
import type { Subscription } from './types.ts';
import { unb64 } from './base64.ts';

export function rawPublic(key: KeyObject): Buffer {
  const jwk = key.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), unb64(String(jwk.x)), unb64(String(jwk.y))]);
}

function hkdf(salt: Uint8Array, info: Uint8Array, length: number, secret: Uint8Array): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, salt, info, length));
}

// The payload for one subscription, as RFC 8291 says (aes128gcm, one record).
export function encrypt(sub: Pick<Subscription, 'keys'>, payload: Buffer): Buffer {
  const uaPublic = unb64(sub.keys.p256dh);
  const auth = unb64(sub.keys.auth);
  const mine = createECDH('prime256v1');
  const asPublic = mine.generateKeys();
  const shared = mine.computeSecret(uaPublic);
  const ikm = hkdf(auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32, shared);
  const salt = randomBytes(16);
  const cek = hkdf(salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16, ikm);
  const nonce = hkdf(salt, Buffer.from('Content-Encoding: nonce\0'), 12, ikm);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([
    cipher.update(Buffer.concat([payload, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(5);
  header.writeUInt32BE(4096, 0);
  header.writeUInt8(asPublic.length, 4);
  return Buffer.concat([salt, header, asPublic, body]);
}
