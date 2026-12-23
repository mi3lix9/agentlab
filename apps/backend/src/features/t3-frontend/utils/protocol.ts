// The T3 desktop's custom-frontend protocol (T3 Code's packages/shared/src/devProxy.ts and its desktop app's
// FrontendServer.ts): the desktop asks a frontend server for its watch stream and for every file with a fresh challenge,
// and only serves what carries an ML-DSA-44 signature over the challenge, this server's instance and the response.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

export const HEADER = 'x-t3code-desktop-frontend';
export const KEY_HEADER = 'x-t3code-frontend-key';
export const PROOF_HEADER = 'x-t3code-frontend-proof';
export const WATCH_PATH = '/@t3code/desktop-frontend';
export const HEARTBEAT_MS = 15_000; // the desktop drops a watch that is silent for three of these
export const MAX_BYTES = 64 * 1024 * 1024; // a signed response is buffered whole on both sides
export const KEY_TYPE = 'ml-dsa-44';
export const CHALLENGE = /^[a-f0-9]{32}$/;

const PROXIED_PREFIXES = ['/api', '/oauth', '/.well-known', '/ws', '/mcp'];

// The paths the desktop never asks a frontend for: they belong to the T3 server.
export const isProxiedPath = (pathname: string): boolean =>
  PROXIED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));

// What is signed: the watch proves only the instance; a file also proves what the desktop asked for and got.
export function proofOf(
  challenge: string,
  instance: string,
  url?: string,
  status?: number,
  type?: string,
  digest?: string,
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify(['t3code-frontend-v1', challenge, instance, url, status, type, digest]),
  );
}

export const sha256Hex = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

// What the desktop shows to compare: the first 24 hex digits of the SHA-256 of the key's base64url text, in fours.
export function fingerprintOf(publicKey: string): string {
  return sha256Hex(publicKey)
    .slice(0, 24)
    .replace(/.{4}(?=.)/g, '$& ');
}

export interface Identity {
  readonly key: KeyObject;
  readonly publicKey: string; // the SPKI, base64url: what the watch sends and the desktop pins
  readonly fingerprint: string;
}

// A new private key as the PEM the server keeps (the desktop pins its public half: it never changes after this).
export const newKeyPem = (): string =>
  generateKeyPairSync(KEY_TYPE as 'ed25519')
    .privateKey.export({ format: 'pem', type: 'pkcs8' })
    .toString();

export function identityOf(pem: string): Identity {
  const key = createPrivateKey(pem);
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64url');
  return { key, publicKey, fingerprint: fingerprintOf(publicKey) };
}

export const signature = (identity: Identity, message: Uint8Array): string =>
  sign(null, message, identity.key).toString('base64url');

// The headers a signed reply to the watch carries.
export function watchHeaders(identity: Identity, instance: string, challenge: string): Record<string, string> {
  return {
    [HEADER]: instance,
    [KEY_HEADER]: identity.publicKey,
    [PROOF_HEADER]: signature(identity, proofOf(challenge, instance)),
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store, no-transform',
  };
}

// The headers of a signed file: the proof covers what the desktop will serve, byte for byte, by its SHA-256.
export function fileHeaders(
  identity: Identity,
  instance: string,
  challenge: string,
  url: string,
  status: number,
  type: string,
  digest: string,
): Record<string, string> {
  const proof = proofOf(challenge, instance, url, status, type, digest);
  return {
    [HEADER]: instance,
    [PROOF_HEADER]: signature(identity, proof),
    'Content-Type': type,
    'Cache-Control': 'no-store',
  };
}
