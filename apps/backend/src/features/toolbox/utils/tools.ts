// The agent's own CLIs (in its home, between image rebuilds): which there are, where each one's releases and installed
// version come from, and what ~/.config/agent/tools.json (read by the hub through the agent's summary) holds.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { githubReleases, HoldSchema, npmVersions, type Feeds, type Published } from '@agentlab/platform/releases';
import { z } from 'zod';

const HOME = homedir();
export const STATE = join(HOME, '.config', 'agent', 'tools.json');
export const BUN_GLOBAL = join(HOME, '.bun', 'install', 'global', 'node_modules');
const ARCH = process.arch === 'arm64' ? 'aarch64' : 'x86_64';

// How a tool's installed version is found: the version its command reports, or a Bun global package's own package.json.
export type Probe = { command: string } | { bunPackage: string };

export interface Tool {
  key: string;
  label: string; // as people know it
  feed: (feeds: Feeds) => Promise<Published[]>;
  installed: Probe;
  install: (p: Pick<Published, 'version' | 'digest'>) => string; // a tools.sh call
  versionCmd?: string; // a command that must run and name the version
  graceMs?: number; // how long a release must be out first (the 7-day rule unless set)
}

export const version = (text: string | undefined): string => /(\d+\.\d+\.\d+[\w.-]*)/.exec(text ?? '')?.[1] ?? '';

// A word for bash -c as one literal argument.
const quoted = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

const plain = (list: Published[]): Published[] => list.filter((p) => /^\d+\.\d+\.\d+$/.test(p.version));

// A global package Bun installed.
function bunPackage(key: string, pkg: string, label: string, versionCmd?: string): Tool {
  return {
    key,
    label,
    feed: async (feeds) => plain(await npmVersions(feeds, pkg)),
    installed: { bunPackage: pkg },
    install: (p) => `bun_tool ${pkg}@${p.version}`,
    ...(versionCmd ? { versionCmd } : {}),
  };
}

export const TOOLS: Tool[] = [
  {
    key: 'claude',
    label: 'Claude Code',
    feed: async (feeds) => plain(await npmVersions(feeds, '@anthropic-ai/claude-code')),
    installed: { command: 'claude' },
    install: (p) => `install_claude ${p.version}`,
    versionCmd: 'claude',
  },
  {
    key: 't3',
    label: 'T3 Code',
    feed: (feeds) => githubReleases(feeds, 'pingdotgg/t3code', { pages: 3 }),
    installed: { command: 't3' },
    install: (p) => `install_t3 ${p.version}`,
    versionCmd: 't3',
    graceMs: 0, // the owner's call: T3 improves often, so its stable releases are taken as soon as they are out
  },
  {
    key: 'herdr',
    label: 'herdr',
    feed: (feeds) => githubReleases(feeds, 'herdrdev/herdr', { asset: `herdr-linux-${ARCH}` }),
    installed: { command: 'herdr' },
    install: (p) => `install_herdr ${quoted(p.version)} ${quoted(p.digest?.replace(/^sha256:/, '') ?? '')}`,
    versionCmd: 'herdr',
  },
  {
    key: 'bun',
    label: 'Bun',
    feed: (feeds) => githubReleases(feeds, 'oven-sh/bun', { prefix: 'bun-v' }),
    installed: { command: '"${HOME}/.bun/bin/bun"' },
    install: (p) => `install_bun ${p.version}`,
    versionCmd: '"${HOME}/.bun/bin/bun"',
  },
  bunPackage('codex', '@openai/codex', 'Codex', 'codex'),
  bunPackage('playwright-mcp', '@playwright/mcp', 'Playwright MCP'),
  bunPackage('mcp-remote', 'mcp-remote', 'mcp-remote'),
  bunPackage('eas', 'eas-cli', 'EAS CLI', 'eas'),
  bunPackage('teamclaude', '@karpeleslab/teamclaude', 'TeamClaude', 'teamclaude'),
];

export const State = z.object({
  at: z.number().default(0),
  versions: z.record(z.string(), z.string()).default({}),
  held: z.record(z.string(), HoldSchema.extend({ label: z.string().default('') })).default({}),
});
export type State = z.infer<typeof State>;

export function shell(line: string): string[] {
  return ['nice', '-n', '15', 'ionice', '-c3', 'bash', '-c', `set -u; . /etc/agent/tools.sh; write_curlrc; ${line}`];
}

export type Outcome = 'current' | 'updated' | 'held' | 'failed';
