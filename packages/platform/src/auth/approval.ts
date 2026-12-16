// A signed approval: proof that the owner, not the agent's own chats, asked for a watch's call, merge or undo. The hub
// signs what the owner does on it; the owner's channels service signs a button press only when the owner made it. Each
// holds its own Ed25519 private key outside the agent's container; the agent's Accounts app has only the public keys,
// mounted read-only, so nothing in that container can make one. It names the exact button it approves (action and
// value, as the companion's chat button carries them), when it was made, and an id used once.
import { createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { z } from 'zod';

export const SIGNERS = ['hub', 'chat'] as const;
export type Signer = (typeof SIGNERS)[number];

export const APPROVAL_MAX_AGE_S = 600; // an approval older than this (or this far in the future) is refused

export const Approval = z.strictObject({
  v: z.literal(1),
  by: z.enum(SIGNERS),
  id: z.string().regex(/^[0-9a-f]{32}$/),
  at: z.number(), // epoch s
  action: z.string().max(100), // the button's action: watch_merge, watch_undo, watch_confirm
  value: z.string().max(500), // the button's value: "<watch>|<hit>|<seen>"
});
export type Approval = z.infer<typeof Approval>;

// What a watch's act is approved as: the companion's button for it ("watch_<action>", "<watch>|<hit>|<seen>"), where
// seen names what the button showed: a hash of the exact calls for an Allow, the reviewed commit for a Merge or Undo.
export function buttonOf(act: { id: string; action: string; hit?: string; seen?: string }): {
  action: string;
  value: string;
} {
  return { action: `watch_${act.action}`, value: `${act.id}|${act.hit ?? ''}|${act.seen ?? ''}` };
}

// A button value's parts (buttonOf).
export function partsOf(value: string): { id: string; hit: string; seen: string } {
  const [id = '', hit = '', seen = ''] = value.split('|');
  return { id, hit, seen };
}

const b64 = (b: Buffer) => b.toString('base64url');

// The approval for a button press, signed with the signer's private key (PEM, PKCS#8).
export function signApproval(
  privatePem: string,
  by: Signer,
  button: { action: string; value: string },
  at = Date.now() / 1000,
): string {
  const body: Approval = { v: 1, by, id: randomBytes(16).toString('hex'), at, ...button };
  const data = Buffer.from(JSON.stringify(body));
  return `${b64(data)}.${b64(sign(null, data, createPrivateKey(privatePem)))}`;
}

// The approval inside a token when its signature is good under the signer's public key (PEM, SPKI), else null.
export function readApproval(token: string, publicKeyOf: (by: Signer) => string): Approval | null {
  const [data, signature, extra] = token.split('.');
  if (!data || !signature || extra !== undefined) return null;
  let body: Approval;
  try {
    const parsed = Approval.safeParse(JSON.parse(Buffer.from(data, 'base64url').toString('utf8')));
    if (!parsed.success) return null;
    body = parsed.data;
  } catch {
    return null;
  }
  const pem = publicKeyOf(body.by);
  if (!pem) return null;
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') return null;
    return verify(null, Buffer.from(data, 'base64url'), key, Buffer.from(signature, 'base64url')) ? body : null;
  } catch {
    return null;
  }
}
