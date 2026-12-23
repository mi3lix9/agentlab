// `git worktree add`, cloned: the options, and the plain parts of reading git's answers.
import type { Effect } from 'effect';

export interface Options {
  git: string;
  clone: string[]; // the copy command; fails, rather than copying, where the disk can't clone
  subvolume: string[]; // makes a btrfs subvolume; fails on any other disk
  snapshot: string[]; // makes a new subvolume holding what another one holds, at once whatever its size
  keepLater: (main: string) => Effect.Effect<void>; // keeps this main checkout's packages for the next worktree, after this command
  cwd: string;
  err: (text: string) => void;
}

export const SKIP = new Set(['.git', '.turbo']); // git's own (the worktree has its link), and a build cache no worktree needs

// Where a repository keeps the copy of its main checkout's packages that new worktrees are snapshots of.
export const KEPT = 'agentlab-packages';

export const LOCKS = ['bun.lock', 'bun.lockb', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];
export const INSTALLED = ['', '.bun', '.pnpm', '.package-lock.json', '.yarn-state.yml']; // what an install touches in node_modules

export interface Done {
  code: number;
  stdout: string;
  stderr: string;
}

// The paths `git worktree list --porcelain` names.
export function worktreePaths(porcelain: string): Set<string> {
  return new Set(
    porcelain
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => l.slice('worktree '.length)),
  );
}
