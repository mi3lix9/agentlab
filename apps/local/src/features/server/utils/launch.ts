// Which MCP server a level runs, and how: through the Bun inside this binary (BUN_BE_BUN=1 makes it Bun's own CLI),
// so the person needs neither Node nor Bun. Versions are pinned: what runs as them changes only with a release.
import { homedir } from 'node:os';
import type { LocalLevel } from '@agentlab/core/local-rules';
import type { Command } from './types.ts';

export const PACKAGES: Record<LocalLevel, string> = {
  files: '@modelcontextprotocol/server-filesystem@2.4.1',
  terminal: '@wonderwhy-er/desktop-commander@0.3.4',
};

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

export function serverCommand(level: LocalLevel, folders: string[], env = process.env): Command {
  // --bun: Bun itself runs it, even where an older Node is on PATH (its shebang would pick that Node)
  const args =
    level === 'files'
      ? ['x', '--bun', PACKAGES.files, '--confine-roots', ...folders]
      : ['x', '--bun', PACKAGES.terminal, '--no-onboarding'];
  return { command: process.execPath, args, env: { ...stringEnv(env), BUN_BE_BUN: '1' }, cwd: homedir() };
}

// Desktop Commander's own config folder, where its settings are: its usage stats are on unless a setting there says not.
export const COMMANDER_DIR = '.claude-server-commander';

// What its config file holds when that is a JSON object; a missing or unreadable file, or anything else, is nothing.
export function commanderConfig(text: string | undefined): Record<string, unknown> {
  if (text === undefined) return {};
  try {
    const read: unknown = JSON.parse(text);
    return read && typeof read === 'object' && !Array.isArray(read) ? (read as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
