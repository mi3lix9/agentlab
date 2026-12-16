// Where each system's registration lives, what the background instance must keep, and how this program runs again.
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LocalSystem } from '@agentlab/core/local-rules';
import { LABEL } from './units.ts';

export type Kind = 'systemd' | 'launchd' | 'task' | 'detached';

export interface Started {
  kind: Kind;
  note: string; // one line about what survives what, when it is less than everything
}

// What the background instance must keep: a config folder set by hand.
export const keptEnv = (env = process.env): Record<string, string> => {
  const home = env['AGENTLAB_LOCAL_HOME'];
  return home ? { AGENTLAB_LOCAL_HOME: home } : {};
};

export const unitFile = (env = process.env, home = homedir()): string =>
  join(env['XDG_CONFIG_HOME'] ?? join(home, '.config'), 'systemd', 'user', 'agentlab-local.service');

export const plistFile = (home = homedir()): string => join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);

// launchd's domain for this user
export const launchdDomain = (uid = process.getuid?.() ?? 501): string => `gui/${uid}`;

// Which manager runs it here, given the system and whether a user systemd answers.
export function kindOn(os: LocalSystem, userSystemd: boolean): Kind {
  switch (os) {
    case 'mac':
      return 'launchd';
    case 'windows':
      return 'task';
    case 'linux':
      return userSystemd ? 'systemd' : 'detached';
  }
}

// How to run this program again: the binary itself, or Bun and this script when run from the source.
export const selfCommandOf = (main: string, mainExists: boolean, execPath = process.execPath): string[] =>
  mainExists && /\.[cm]?[jt]s$/.test(main) ? [execPath, main] : [execPath];

export const LINGER_NOTE =
  'It starts when you sign in. To keep it running while you are signed out: sudo loginctl enable-linger $USER';
export const NO_SYSTEMD_NOTE =
  'There is no systemd for your user here, so it runs until this computer restarts; run agentlab-local again after one.';
export const taskNote = (why: string): string =>
  `It runs until you sign out: Windows would not add its sign-in task (${why.slice(0, 160)})`;
