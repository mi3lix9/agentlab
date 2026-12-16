// `git worktree add`, cloned: the options, and the plain parts of reading git's answers.
export interface Options {
  git: string;
  clone: string[]; // the copy command; fails, rather than copying, where the disk can't clone
  cwd: string;
  err: (text: string) => void;
}

export const SKIP = new Set(['.git', '.turbo']); // git's own (the worktree has its link), and a build cache no worktree needs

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
