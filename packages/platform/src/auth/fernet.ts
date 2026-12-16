// Fernet tokens (the spec Python's cryptography implements), byte-compatible with it: the gate's session and sign-in
// cookies were minted by the Python gate, and they must keep opening after the move to TypeScript.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { MINUTE_MS, SECOND_MS } from '../utils/time.ts';
import { derive, keyBytes } from './proof.ts';

const VERSION = 0x80;
const MAX_CLOCK_SKEW_MS = MINUTE_MS; // a token may claim to come from the future this far
const TOKEN = /^[A-Za-z0-9_-]+={0,2}$/;

export class Fernet {
  private readonly signing: Buffer;
  private readonly encryption: Buffer;

  // `key`: the 32 raw bytes (Python's Fernet takes them base64-encoded).
  constructor(key: Uint8Array) {
    if (key.length !== 32) throw new Error('a Fernet key is 32 bytes');
    this.signing = Buffer.from(key.subarray(0, 16));
    this.encryption = Buffer.from(key.subarray(16));
  }

  // `now` is epoch ms; the token's own timestamp is epoch seconds, as the Fernet spec has it.
  encrypt(data: Uint8Array, now = Date.now(), iv: Uint8Array = randomBytes(16)): string {
    const head = Buffer.alloc(9);
    head[0] = VERSION;
    head.writeBigUInt64BE(BigInt(Math.trunc(now / SECOND_MS)), 1);
    const cipher = createCipheriv('aes-128-cbc', this.encryption, iv);
    const body = Buffer.concat([head, iv, cipher.update(data), cipher.final()]);
    const mac = createHmac('sha256', this.signing).update(body).digest();
    return Buffer.concat([body, mac])
      .toString('base64url')
      .padEnd(Math.ceil((body.length + 32) / 3) * 4, '=');
  }

  // The plaintext, or undefined for anything not ours, tampered with, older than `ttlSeconds` (Fernet's own unit) or from
  // the future. `now` is epoch ms.
  decrypt(token: string, ttlSeconds?: number, now = Date.now()): Buffer | undefined {
    if (!TOKEN.test(token)) return undefined;
    const raw = Buffer.from(token, 'base64url');
    if (raw.length < 1 + 8 + 16 + 16 + 32 || raw[0] !== VERSION || (raw.length - 57) % 16 !== 0) return undefined;
    const stamp = Number(raw.readBigUInt64BE(1)) * SECOND_MS;
    if (ttlSeconds !== undefined && stamp + ttlSeconds * SECOND_MS < now) return undefined;
    if (now + MAX_CLOCK_SKEW_MS < stamp) return undefined;
    const body = raw.subarray(0, -32);
    const want = createHmac('sha256', this.signing).update(body).digest();
    if (!timingSafeEqual(want, raw.subarray(-32))) return undefined;
    try {
      const decipher = createDecipheriv('aes-128-cbc', this.encryption, raw.subarray(9, 25));
      return Buffer.concat([decipher.update(raw.subarray(25, -32)), decipher.final()]);
    } catch {
      return undefined; // bad padding
    }
  }
}

// The Fernet for one use of session.key ('agentlab session v1', 'agentlab pending v1'): the gate's cookie keys.
export function cookieFernet(sessionKeyText: string, label: string): Fernet {
  return new Fernet(derive(keyBytes(sessionKeyText), label));
}
