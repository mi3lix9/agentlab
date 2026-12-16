// The T3 desktop's side of the frontend protocol, as its FrontendServer.ts does it (node:crypto, ML-DSA-44): the watch that
// pins a key and an instance, and a signed GET whose proof covers the path, status, type and digest of the bytes received.
import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from 'node:crypto';

export const HEADER = 'x-t3code-desktop-frontend';
export const KEY = 'x-t3code-frontend-key';
export const PROOF = 'x-t3code-frontend-proof';

// the desktop's frontendProof (devProxy.ts): an undefined part is null in the JSON
export const proofOf = (parts: (string | number | undefined)[]): Uint8Array =>
  new TextEncoder().encode(JSON.stringify(['t3code-frontend-v1', ...parts].map((p) => p ?? null)));

export const challenge = (): string => randomBytes(16).toString('hex');

// the desktop's verifyServer: the key the watch names, and whether it signed the challenge and the instance
export function verifiedWatch(
  headers: Headers,
  asked: string,
): { key: KeyObject; publicKey: string; instance: string } | null {
  const instance = headers.get(HEADER);
  const publicKey = headers.get(KEY);
  const signature = headers.get(PROOF);
  if (!instance || !publicKey || !signature || !/^[\w-]{1,4096}$/.test(publicKey)) return null;
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64url'), format: 'der', type: 'spki' });
  const ok =
    key.asymmetricKeyType === 'ml-dsa-44' &&
    verify(
      null,
      proofOf([asked, instance, undefined, undefined, undefined, undefined]),
      key,
      Buffer.from(signature, 'base64url'),
    );
  return ok ? { key, publicKey, instance } : null;
}

// the desktop's proxySigned: a file's proof over its path, status, type and the digest of the bytes it received
export async function signedFile(
  origin: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ response: Response; bytes: Uint8Array; verified: boolean }> {
  const asked = challenge();
  const watch = await fetch(`${origin}/@t3code/desktop-frontend`, { headers: { [HEADER]: asked } });
  const identity = verifiedWatch(watch.headers, asked);
  await watch.body?.cancel();
  if (!identity) throw new Error('the watch was not signed');
  const next = challenge();
  const response = await fetch(`${origin}${path}`, { headers: { ...headers, [HEADER]: next }, redirect: 'manual' });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = createHash('sha256').update(bytes).digest('hex');
  const proof = proofOf([
    next,
    identity.instance,
    path,
    response.status,
    response.headers.get('content-type') ?? '',
    digest,
  ]);
  const signature = response.headers.get(PROOF);
  const verified =
    response.headers.get(HEADER) === identity.instance &&
    signature !== null &&
    signature !== '' &&
    verify(null, proof, identity.key, Buffer.from(signature, 'base64url'));
  return { response, bytes, verified };
}
