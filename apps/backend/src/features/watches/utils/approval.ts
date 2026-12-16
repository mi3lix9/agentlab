// A watch's confirm, merge and undo go through only with the owner's signed approval (@agentlab/platform/auth/approval):
// the hub's, or their channels service's for a button they pressed. Accounts checks it with the public keys mounted
// read-only from the host (env.approvers: hub.pub, chat.pub), so the agent's own chats, which share this app's files
// and key, can't make one. It must name this exact act and what it showed (the calls, or the reviewed commit), be
// fresh, and not have been used before. It is kept with what it approved and read again each time that is used.
import { join } from 'node:path';
import {
  APPROVAL_MAX_AGE_S,
  buttonOf,
  partsOf,
  readApproval,
  type Approval,
  type Signer,
} from '@agentlab/platform/auth/approval';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import type { Store } from './store.ts';

const APPROVAL_MAX_AGE_MS = APPROVAL_MAX_AGE_S * SECOND_MS;

// The refusal of an approval for a button that showed something else than what the act would do now.
export const CHANGED = 'it changed since you saw it';

// The approval in a token when the hub or the owner's channels service signed it, whenever that was; else null.
export function signedApproval(s: Store, token: string): Approval | null {
  return token ? readApproval(token, (by: Signer) => s.files.text(join(s.ctx.env.approvers, `${by}.pub`))) : null;
}

// '' when the approval lets this act through (and it is used up), else why not (CHANGED when it showed other things).
export function approvalRefused(
  s: Store,
  act: { id: string; action: string; hit?: string; seen: string },
  token: string,
): string {
  if (!token) return 'it carries no approval';
  const a = signedApproval(s, token);
  if (!a) return 'its approval is not signed by the hub or your chat';
  const got = partsOf(a.value);
  if (a.action !== buttonOf(act).action || got.id !== act.id || got.hit !== (act.hit ?? ''))
    return 'its approval is for something else';
  const now = s.ctx.now();
  // a signed approval keeps its `at` in epoch seconds (its token is read by other releases)
  if (Math.abs(now - a.at * SECOND_MS) > APPROVAL_MAX_AGE_MS) return 'its approval ran out';
  if (got.seen !== act.seen) return CHANGED;
  s.repo.sweepApprovals(now - 2 * APPROVAL_MAX_AGE_MS);
  return s.repo.useApproval(a.id, now) ? '' : 'its approval was used already';
}
