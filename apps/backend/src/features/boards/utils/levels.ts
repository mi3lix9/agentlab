// What a board role lets someone do with its issues, and what two limits together allow.
import { roleAtLeast, type BoardRole } from '@agentlab/core/docket-model';
import type { Level } from './types.ts';

// What a role may do: a member works, anyone else reads.
export function cap(role: BoardRole | undefined): Level | undefined {
  if (role === undefined) return undefined;
  return roleAtLeast(role, 'member') ? 'work' : 'read';
}

// The lower of two limits (none: nothing).
export function lower(a: Level | undefined, b: Level | undefined): Level | undefined {
  if (a === undefined || b === undefined) return undefined;
  return a === 'work' && b === 'work' ? 'work' : 'read';
}
