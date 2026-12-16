// Code mode's service (supervisord's `code-mode`, running only while the owner has it on; codemode.ts switches it):
// one pctx for the whole agent on 127.0.0.1:PORT, which Claude Code and Codex reach over HTTP, in front of one copy of
// each of the agent's connectors.
//
// Each connector runs once here and is offered to pctx through its own unix socket, with all its tools but those that
// need the owner's OK (needsOwner): those are left out and refused, so they stay direct tool calls, asked first. A
// connector is offered once it answered the MCP handshake and its tool list (within PROBE_SECONDS, each in parallel);
// one that didn't is left out, named in the server's instructions, and tried again every RETRY_SECONDS, so it never
// stops the others.
import * as connectors from './connectors.ts';
import type { Ctx } from '@/core/agent-ctx.ts';

export const PORT = 8792;
export const URL = `http://127.0.0.1:${PORT}/mcp`;
export const PCTX = '/usr/local/bin/pctx';
export const TIMES = { probeMs: 30_000, retryMs: 300_000, tickMs: 10_000, callMs: 600_000 };
const AUTH_VAR = 'CODE_MODE_AUTH'; // a token connector's Authorization header, handed to its mcp-remote
const DESCRIPTION =
  "Your owner's connectors (GitHub, Linear, Sentry, ...) as TypeScript functions, for work that needs many calls. " +
  'Find them with list_functions and get_function_details, then write ONE script for execute_typescript: define ' +
  '`async function run()`, await each `Namespace.function({...})`, filter in code and return only what you need. ' +
  "Scripts may read and change things for the work your owner asked for. Tools that need your owner's OK " +
  '(merging, deleting, closing, messages and comments to people, sharing and access, deploys, money) are not ' +
  'offered here: ask your owner first, then call the tool directly.';
// What needs the owner's OK (merges, deletes, closing issues or PRs, messages to people, access, live deploys, money)
// as the verbs a tool's name says it with. A tool needs it when its name has one of them and no reading word
// (get_comment only reads), or the connector marks it destructive; one the connector marks read-only never does.
const OWNER_WORDS = new Set(
  [
    'merge delete remove destroy purge erase close force',
    'send email message reply comment post publish notify',
    'invite share grant revoke',
    'deploy rollback promote',
    'pay charge refund transfer payout purchase',
  ]
    .join(' ')
    .split(' '),
);
const READ_WORDS = new Set(
  'get list search find fetch read query describe show view count lookup retrieve whoami'.split(' '),
);

// A name's words, split at _, -, spaces and camelCase.
export function words(name: string): string[] {
  return [...name.matchAll(/[A-Z]?[a-z0-9]+|[A-Z]+(?![a-z])/g)].map((m) => m[0].toLowerCase());
}

export function needsOwner(tool: { name: string; annotations?: Record<string, unknown> | undefined }): boolean {
  const hints = tool.annotations ?? {};
  if (hints['readOnlyHint'] === true) return false;
  const w = words(tool.name);
  return hints['destructiveHint'] === true || (w.some((x) => OWNER_WORDS.has(x)) && !w.some((x) => READ_WORDS.has(x)));
}

export interface Spec {
  command: string[];
  env: Record<string, string>;
}

// The connectors that may answer: token ones, and OAuth ones signed in, each through mcp-remote; the key is its
// namespace in scripts.
export function specs(ctx: Ctx): Record<string, Spec> {
  const out: Record<string, Spec> = {};
  const store = connectors.load(ctx);
  for (const name of Object.keys(store).sort()) {
    const s = store[name];
    if (!s) continue;
    const key = name.replaceAll('-', '_');
    if (s.shared && connectors.signedIn(ctx, name)) out[key] = { command: [ctx.paths.mcpRemote, s.url], env: {} };
    else if (s.header) {
      out[key] = {
        command: [ctx.paths.mcpRemote, s.url, '--header', `Authorization:\${${AUTH_VAR}}`],
        env: { [AUTH_VAR]: s.header },
      };
    }
  }
  return out;
}

export type Message = Record<string, unknown>;

export function refused(text: string) {
  return { content: [{ type: 'text', text }], isError: true };
}

export function noAnswer(what: string, ms: number): string {
  return `no answer to ${what} in ${ms / 1000}s`;
}

// pctx.json: each connector that answered, through its socket (nc relays pctx's stdio to it); the instructions name
// the ones left out.
export function pctxConfig(up: { key: string; socket: string }[], leftOut: string[]) {
  const description = leftOut.length
    ? `${DESCRIPTION} Not available right now (use their direct tools): ${[...leftOut].sort().join(', ')}.`
    : DESCRIPTION;
  return {
    name: 'code',
    version: '1.0.0',
    description,
    servers: up.map((c) => ({ name: c.key, command: 'nc', args: ['-NU', c.socket] })),
    logger: { level: 'warn', colors: false },
  };
}
