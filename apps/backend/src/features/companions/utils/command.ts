// The `companion` command's words: its usage, the flags and what a run of it ends with, and what it needs from outside
// (its records, files, stdin and the clock).
import { homedir } from 'node:os';
import { SECRETS, type SecretsMap } from '@agentlab/platform/cluster';
import { readStdin, spawnInherit, stdinIsTTY, writeErr, writeOut } from '@agentlab/platform/io/stdio';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import type { Companion, Companions, CompanionInput } from '@agentlab/core/accounts';
import type { z } from 'zod';
import SLACK_TEMPLATE from '@agentlab/platform/chat/slack/manifest.yml' with { type: 'text' };
import type { Command } from './companion-command.ts';
import { Exit } from '@/core/utils/exit.ts';
import { LIVE } from './live.ts';

export const USAGE = `companion: create, change and look after your companions. Each is one record on this agent (its name,
@handle, role and prompt, model, Docket tools and connectors), kept by the Accounts app and edited the same from the
hub. A companion without a bot is T3 chats here, asked by @mention on Docket; one with a bot also runs in its own
container (its code is /workspace/companions/<name>, a git repo you may change) and is reached in chat apps through
your owner's channels (\`channel attach\`).
  companion list                                  your companions and how each is doing
  companion show <name>                           its record
  companion tools                                 the Docket tools and connectors a companion can be given
  companion create <name> [--display-name X] [--bot] [record flags]
                                                  a new companion. No --bot: only T3 chats here. With --bot, its bot
                                                  too: prints its checkout; then \`channel attach <id> <name>\`
  companion bot <name>                            a companion without a bot gets one
  companion edit <name> [--display-name X] [record flags]
                                                  change its record
      record flags: --role "one line"  --prompt "text" | @file  --model default|fast
                    --tools read|all|none|<tool,tool,...>  --connectors <name,name,...> | none
  companion status <name>                         its bot's heartbeat and last error
  companion logs <name> [-f]                      its bot's log (-f follows it)
  companion test <name>                           run the checkout's tests here (bun test; before every restart)
  companion restart|stop|start <name>             restart also picks up code and dependency changes
  companion manifest <name> [--display-name X]    the Slack app for it (before it is on Slack too): the one-click
                                                  link and the YAML to paste
  companion remove <name>                         remove it: its record, and its bot from the cluster (its checkout
                                                  stays)
  companion secret <name> <key>                   set a secret; the value is read from stdin, never the command line
  companion settings <name> <json | @file>        merge into its bot's settings
The agent has no network path to the host, so every change to a bot goes through files the host's watcher acts on:
~/.agentlab/requests/<id>.json, answered in ~/.agentlab/results/<id>.json.
`;

export const CODE = '/workspace/companions';
export const STATE = '/workspace/.companion';
export const SLACK_MANIFEST = 'packages/platform/src/chat/slack/manifest.yml'; // in a companion's checkout
export const SLACK_NEW_APP = 'https://api.slack.com/apps?new_app=1&manifest_yaml=';
export const TEMPLATE: string = typeof SLACK_TEMPLATE === 'string' ? SLACK_TEMPLATE : ''; // bundled as text
const BOT_ACTIONS = ['restart', 'stop', 'start'] as const;
export type BotAction = (typeof BOT_ACTIONS)[number];
export const RECORD_FLAGS: Record<string, RecordKey> = {
  '--role': 'role',
  '--prompt': 'prompt',
  '--model': 'model',
  '--tools': 'tools',
  '--connectors': 'connectors',
};
export type RecordKey = 'role' | 'prompt' | 'model' | 'tools' | 'connectors';

export function fail(message: string): never {
  throw new Exit(`companion: ${message}`);
}

type Listed = z.infer<typeof Companions>;
export type Rec = Listed['companions'][number];

// The Accounts app's companion records (@agentlab/core/accounts); every failure is an Exit with its reason.
export interface Records {
  list(): Promise<Listed>;
  save(values: z.input<typeof CompanionInput>): Promise<Companion>;
  remove(id: string): Promise<void>;
}

export interface Deps {
  home: string; // its .agentlab/requests and .agentlab/results
  live: string; // the watcher's list of this agent's bots
  code: string; // the companions' checkouts
  state: string; // their status files and logs
  records: Records;
  secrets: SecretsMap;
  waitMs: number;
  createWaitMs: number;
  readStdin: () => Promise<string>;
  stdinIsTTY: boolean;
  out: (text: string) => void;
  err: (text: string) => void;
  spawn: (cmd: string[], cwd?: string) => Promise<number>; // inherits stdio -> exit code
  now: () => number; // epoch ms
}

export function defaults(records: Records): Deps {
  return {
    home: homedir(),
    live: LIVE,
    code: CODE,
    state: STATE,
    records,
    secrets: SECRETS,
    waitMs: MINUTE_MS,
    createWaitMs: 5 * MINUTE_MS,
    readStdin,
    stdinIsTTY: stdinIsTTY(),
    out: writeOut,
    err: writeErr,
    spawn: spawnInherit,
    now: () => Date.now(),
  };
}

export const title = (name: string): string =>
  name
    .replaceAll('-', ' ')
    .split(' ')
    .map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w))
    .join(' ');

export interface Options {
  displayName: string;
  bot: boolean;
  role?: string;
  prompt?: string;
  model?: string;
  tools?: string;
  connectors?: string;
}

// The flags of `rest` (--bot takes no value). An unknown flag or one without its value prints the usage.
export function options(
  rest: readonly string[],
  flags: readonly string[] = ['--display-name', '--bot', ...Object.keys(RECORD_FLAGS)],
): Options {
  const out: Options = { displayName: '', bot: false };
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i] ?? '';
    if (flag === '--bot' && flags.includes(flag)) {
      out.bot = true;
      i -= 1;
      continue;
    }
    const value = rest[i + 1];
    if (!flags.includes(flag) || value === undefined) throw new Exit(USAGE);
    if (flag === '--display-name') out.displayName = value;
    else {
      const key = RECORD_FLAGS[flag];
      if (key) out[key] = value;
    }
  }
  return out;
}

// What a run of the command exits with: an Exit's code (its message on stderr), 0, or the usage's 2.
export async function run(command: Command, argv: readonly string[], err: (text: string) => void): Promise<number> {
  try {
    return await command.main(argv);
  } catch (error) {
    if (error instanceof Exit) {
      err(`${error.message.trimEnd()}\n`);
      return error.code;
    }
    throw error;
  }
}
