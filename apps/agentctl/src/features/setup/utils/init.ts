// What `agentctl init` reads and returns: the group, the next steps, the config edit.
import type { Effect } from 'effect';
import type { Failed, TimeoutExpired } from '@/core/errors.ts';
import type { Plan, RunOptions } from '@/core/util.ts';

export const GROUP = 'agentlab';

// What init reads of a group (getent's line).
export interface Group {
  gid: number;
  members: string[];
}

export type GetGroup = (name: string) => Effect.Effect<Group | null, Failed | TimeoutExpired>;

export interface InitResult {
  next: string[];
}

export interface EditResult {
  checked: boolean;
  agents?: number;
}

export interface InitOptions {
  binDir?: string;
  user?: string;
  get?: GetGroup;
  plan?: Plan;
}

export type Runner = (cmd: string[], opts?: RunOptions) => Effect.Effect<[number, string], Failed | TimeoutExpired>;

export interface EditOptions {
  editor?: string;
  runner?: Runner;
  isatty?: boolean;
}

// The group in getent's line ('agentlab:x:998:sara,omar'), null when getent found none.
export const parseGroup = (rc: number, out: string): Group | null => {
  if (rc) return null;
  const [, , gid = '', members = ''] = out.trim().split(':');
  return { gid: Number(gid), members: members.split(',').filter(Boolean) };
};
