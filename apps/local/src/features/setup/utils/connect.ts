// `agentlab-local --hub … --agent … --code …`, the command the hub's sheet shows: what the command line says, and what to
// share from it. It asks nothing: what to share has plain defaults, which flags change.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Config } from '@/core/utils/config.ts';

// what the command line says (everything is optional: a saved setup answers the rest)
export interface Connect {
  hub: string;
  agent: string;
  code: string;
  name: string;
  folders: string[];
  terminal: boolean;
}

export const NOT_PAIRED = 'Not paired with a hub yet: run the command from the hub’s “Connect your computer” sheet.';

const expand = (p: string, home: string) => resolve(p.trim().replace(/^~(?=$|[/\\])/, home));

// What to share: the flags over what was saved over the defaults (files only, in one folder of its own).
export function chosen(was: Config | undefined, a: Connect, home = homedir()): Pick<Config, 'level' | 'folders'> {
  const level = a.terminal ? 'terminal' : (was?.level ?? 'files');
  if (level === 'terminal') return { level, folders: [] };
  const named = [...new Set(a.folders.map((f) => expand(f, home)))];
  // with nothing said or saved: a folder of its own for the agent, made by the caller
  const folders = named.length ? named : was?.folders.length ? was.folders : [join(home, 'agentlab')];
  return { level, folders };
}

export const same = (a: Config, b: Config): boolean => JSON.stringify(a) === JSON.stringify(b);
