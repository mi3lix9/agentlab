// URL-safe base64, as web push writes keys and signatures.

export function b64(b: Uint8Array): string {
  return Buffer.from(b).toString('base64url');
}

export function unb64(s: string): Buffer {
  return Buffer.from(s, 'base64url');
}
