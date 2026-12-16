// The throttle's shim links: where the heavy tools may be, and which names are the shim's.
import { homedir } from 'node:os';

export interface Options {
  shims: string; // the folder first on PATH
  shim: string; // the shim script, whose TOOLS line names the heavy tools
  toolDirs: string[];
  settleMs: number;
}

export function defaults(home = homedir()): Options {
  return {
    shims: '/usr/local/lib/agent-shims',
    shim: '/usr/local/lib/agent-throttle/shim',
    toolDirs: [
      '/home/linuxbrew/.linuxbrew/bin',
      '/home/linuxbrew/.linuxbrew/sbin',
      `${home}/.local/bin`,
      `${home}/.npm-global/bin`,
      `${home}/.cargo/bin`,
      `${home}/go/bin`,
      `${home}/.bun/bin`,
      '/usr/local/go/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ],
    settleMs: 300,
  };
}

export const OWN = new Set(['git']); // shims of other parts of the image (agent-git, for cloned worktrees): never strays
export const LINK = '../agent-throttle/shim';

// The tool names on the shim script's TOOLS line; undefined when it has none.
export function heavyToolsOf(script: string): Set<string> | undefined {
  const line = /^TOOLS="(.*)"$/m.exec(script);
  return line ? new Set((line[1] ?? '').split(/\s+/).filter(Boolean)) : undefined;
}
