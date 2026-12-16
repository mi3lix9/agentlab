// What a companion's checkout is to the template update: git in it as its owner, and the scratch folders git reaches.
import type { Effect } from 'effect';
import type { Fails } from '@/core/utils/calling.ts';

// The agent's running container, where git runs for its checkout: the agent's git wrote the checkout and may use a
// repository extension the host's older git refuses (relativeWorktrees from git 2.48).
export interface Inside {
  container: string;
  map: (hostPath: string) => string | null; // a host path as the container sees it, null when it doesn't mount it
}

// A temp folder root made for git: `path` is where git reaches it, `here` where root itself writes in it (through the
// open folder above it, so a part of the path swapped for a link since can't send root's writes elsewhere).
export interface Scratch {
  path: string;
  here: string;
  own: Effect.Effect<void>; // handed to the checkout's owner, deepest first and never through a link
  drop: Effect.Effect<void>; // removed through the open folder above it
}

// git in one companion checkout as its owner (in the agent's container when `inside`); refuses a checkout or .git
// reached through a symlink anywhere below `base` (the agent's folder, or the folder holding it).
export interface Checkout {
  readonly path: string;
  readonly uid: number;
  readonly inside: Inside | null;
  // root runs this for an owner who isn't root: what root makes for git to use is handed to the owner
  forOwner(): Effect.Effect<boolean>;
  asOwner(): Effect.Effect<string[]>;
  git(args: string[], check?: boolean, env?: Record<string, string>): Effect.Effect<[number, string], Fails>;
  // a new temp folder git can reach, root's (0700) until `own`: under the checkout's .git when git runs in the
  // container (it mounts only that), else in the host's temp folder
  scratch(prefix: string): Effect.Effect<Scratch, Fails>;
  // why host git can't read the checkout at all (a repository extension newer than it), or ''
  unreadable(): Effect.Effect<string, Fails>;
  rev(ref: string): Effect.Effect<string, Fails>;
  has(rev: string, file: string): Effect.Effect<boolean, Fails>;
  root(): Effect.Effect<string, Fails>;
  ensureBranch(): Effect.Effect<boolean, Fails>;
  // tree id of the template as git would store it; with `objects`, new objects go only there (dry run)
  snapshotTree(objects?: string): Effect.Effect<string, Fails>;
  // a new commit on the template branch, without touching HEAD or the working tree: [the tip before, the new commit]
  commitSnapshot(tree: string, label: string): Effect.Effect<[string, string], Fails>;
  clean(): Effect.Effect<boolean, Fails>;
  merging(): Effect.Effect<boolean, Fails>;
}
