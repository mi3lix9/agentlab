// Where agentlab-local keeps its setup: the system's per-user config folder, or AGENTLAB_LOCAL_HOME when set.
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LocalSystem } from '@agentlab/core/local-rules';

export function system(platform: NodeJS.Platform = process.platform): LocalSystem {
  if (platform === 'darwin') return 'mac';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

export function configDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (env['AGENTLAB_LOCAL_HOME']) return env['AGENTLAB_LOCAL_HOME'];
  const home = env['HOME'] ?? env['USERPROFILE'] ?? homedir();
  switch (system(platform)) {
    case 'mac':
      return join(home, 'Library', 'Application Support', 'agentlab-local');
    case 'windows':
      return join(env['APPDATA'] ?? join(home, 'AppData', 'Roaming'), 'agentlab-local');
    case 'linux':
      return join(env['XDG_CONFIG_HOME'] ?? join(home, '.config'), 'agentlab-local');
  }
}

export const configFile = (dir = configDir()) => join(dir, 'config.json');
export const stateFile = (dir = configDir()) => join(dir, 'running.json');
export const logFile = (dir = configDir()) => join(dir, 'agentlab-local.log');
export const binDir = (dir = configDir()) => join(dir, 'bin');
