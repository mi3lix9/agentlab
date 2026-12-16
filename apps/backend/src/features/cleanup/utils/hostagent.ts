// The host agent's home (<data>/hostagent/home) grows outside any agent's disk: every T3 chat in a worktree leaves a
// checkout with its node_modules, and its tools' caches grow. The cleanup removes a T3 worktree once it is idle (its
// chats archived or deleted, or none ran for IDLE_DAYS) and safe (nothing uncommitted, untracked or on no remote), and
// trims its caches. The host agent is root's own, so git runs on its repositories directly (hostagent.service.ts).
import type { WorktreeUse } from '@agentlab/core/runtime';
import type { Effect } from 'effect';
import { SECOND_MS } from '@agentlab/platform/utils/time';

export const IDLE_DAYS = 7;
export const T3_TREES = '.t3/worktrees'; // in the home: <project>/<name>

// An agent's worktree use with its times in epoch ms: the agent's Accounts app answers in epoch seconds.
export function inMs(use: WorktreeUse): WorktreeUse {
  return { ...use, done: use.done === null ? null : use.done * SECOND_MS, last: use.last * SECOND_MS };
}

// git on a repository: its exit code and combined output
export type Git = (args: string[]) => Promise<{ code: number; out: string }>;

export const DONE_PR_DAYS = 1; // a worktree whose PR is merged or closed goes once its chat was quiet this long
export const LEFTOVER_DAYS = 3; // one with unsaved changes whose PR is merged goes once untouched this long (saved as a ref)
export const SAVED_REFS = 'refs/agentlab/removed'; // where a removed worktree's unsaved changes are kept in its repository

// What the worktree's branch has on GitHub: its PR's state ('none': no PR; 'unknown': nobody could say) and, for a merged
// one, its last commit (`head`) or that git itself found the worktree's HEAD in main (`inMain`).
export interface PrLook {
  state: 'open' | 'merged' | 'closed' | 'none' | 'unknown';
  head: string;
  inMain?: true;
}
export type Prs = (wt: string, branch: string) => Effect.Effect<PrLook>;

// `gh pr list --json state,headRefOid`: open if any PR of the branch is open, else merged, else closed.
export function prLook(out: string): PrLook {
  let list: unknown;
  try {
    list = JSON.parse(out);
  } catch {
    return { state: 'unknown', head: '' };
  }
  if (!Array.isArray(list)) return { state: 'unknown', head: '' };
  const prs = list.filter(
    (p): p is { state: string; headRefOid?: string } => typeof (p as { state?: unknown } | null)?.state === 'string',
  );
  if (prs.some((p) => p.state === 'OPEN')) return { state: 'open', head: '' };
  const merged = prs.find((p) => p.state === 'MERGED');
  if (merged) return { state: 'merged', head: merged.headRefOid ?? '' };
  return { state: prs.length ? 'closed' : 'none', head: '' };
}
