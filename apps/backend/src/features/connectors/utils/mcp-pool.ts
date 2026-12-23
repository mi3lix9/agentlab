// The agent's connectors reached from code, with no model: their tools' marks (which a check chat may call: engine.ts
// gate), a release signal's deploy list, and their sign-ins. Each through the same mcp-remote and sign-in files Claude
// Code and Codex use (code mode's spec), so mcp-remote renews an OAuth token before it expires under its own lease,
// shared with every chat's copy. One process per connector while the watches or the sign-in keeper use it, closed when
// idle. A sign-in mcp-remote can't renew shows as it asking for a browser sign-in on stderr: that is an AuthError, never
// a hang.
import { withTimeout } from '@agentlab/platform/utils/timeout';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { Stream } from 'node:stream';
import type { Ctx } from '@/core/agent-ctx.ts';
import { errorText } from '@agentlab/platform/utils/text';
import { load, signedIn } from './connectors.ts';

// What a tool answered.
export interface Answer {
  isError?: boolean | undefined;
  content?: unknown;
  structuredContent?: unknown;
}

export interface Spec {
  command: string[];
  env: Record<string, string>;
}

export interface Tool {
  name: string;
  inputSchema?: { type?: string; properties?: Record<string, unknown>; required?: string[] } | undefined;
  annotations?: { readOnlyHint?: boolean | undefined; destructiveHint?: boolean | undefined } | undefined;
}

// Whether code may call a tool unattended: one its server marks read-only, or one the owner approved on a confirm card;
// one marked destructive never, approved or not. Everything else asks the owner first.
export type Trust = 'read_only' | 'approved' | 'asks' | 'refused';

export function trustOf(tool: Tool, approved: boolean): Trust {
  if (tool.annotations?.destructiveHint === true) return 'refused';
  if (tool.annotations?.readOnlyHint === true) return 'read_only';
  return approved ? 'approved' : 'asks';
}

const READ_WORDS = new Set([
  'get',
  'list',
  'query',
  'search',
  'read',
  'find',
  'describe',
  'fetch',
  'count',
  'view',
  'show',
]);

// A tool name's first word, split on camelCase, snake_case and kebab-case: "queryDataset" is "query".
const firstWord = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)[0]
    ?.toLowerCase() ?? '';

// Whether a check may call a tool: one its server marks read-only, or one not marked destructive whose name reads
// (get, list, query...), since some servers leave their query tools unmarked. Never one marked destructive.
export function isReadTool(tool: Tool): boolean {
  if (tool.annotations?.destructiveHint === true) return false;
  return tool.annotations?.readOnlyHint === true || READ_WORDS.has(firstWord(tool.name));
}

// The names of the tools a check may call, sorted.
export const readTools = (tools: Tool[]): string[] =>
  tools
    .filter(isReadTool)
    .map((t) => t.name)
    .sort();

export class McpError extends Error {
  readonly kind: 'auth' | 'not_connected' | 'down';
  constructor(kind: McpError['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface Mcp {
  // `keepMs`: the process stays open at least that long after the call, even when idle (a short-lived token's renewals)
  tools(server: string, keepMs?: number): Promise<Tool[]>;
  call(server: string, tool: string, args: Record<string, unknown>): Promise<Answer>;
  close(): Promise<void>;
}

const AUTH_WORDS = /authoriz|please (?:sign|log) ?in|oauth|invalid_grant|unauthorized|401/i;
const AUTH_HEADER = 'WATCH_AUTH'; // a token connector's Authorization header, handed to its mcp-remote

// How to reach a connector: an OAuth one only when signed in, a token one with its header; undefined when it isn't one.
export function specOf(ctx: Ctx, server: string): Spec | 'not_signed_in' | undefined {
  const s = load(ctx)[server];
  if (!s) return undefined;
  if (s.shared) {
    if (!signedIn(ctx, server)) return 'not_signed_in';
    return { command: [ctx.paths.mcpRemote, s.url], env: { BROWSER: 'true' } };
  }
  if (s.header) {
    return {
      command: [ctx.paths.mcpRemote, s.url, '--header', `Authorization:\${${AUTH_HEADER}}`],
      env: { [AUTH_HEADER]: s.header },
    };
  }
  return undefined;
}

export const TIMES = { connectMs: 30_000, callMs: 60_000, idleMs: 120_000 };

interface Open {
  client: Client;
  stderr: string[];
  used: number;
  keepUntil: number; // epoch ms: not closed as idle before then
  tools?: Tool[];
}

// How a connector's transport is opened: its process over stdio, or (in tests) any transport; `stderr` is what the
// pool reads a sign-in prompt from.
export type Opener = (spec: Spec) => Transport & { stderr?: Stream | null };

const stdio: Opener = (spec) => {
  const [command = '', ...args] = spec.command;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...spec.env })) if (v !== undefined) env[k] = v;
  return new StdioClientTransport({ command, args, env, stderr: 'pipe' });
};

// Runs `run` every `ms` until the returned function is called (the pool's sweep of idle connectors).
export type Ticker = (run: () => void, ms: number) => () => void;

export class McpPool implements Mcp {
  private readonly open = new Map<string, Promise<Open>>();
  private stopTicks: (() => void) | undefined;
  private readonly specFor: (server: string) => Spec | 'not_signed_in' | undefined;
  private readonly ticks: Ticker;
  private readonly opener: Opener;

  constructor(specFor: (server: string) => Spec | 'not_signed_in' | undefined, every: Ticker, opener: Opener = stdio) {
    this.specFor = specFor;
    this.ticks = every;
    this.opener = opener;
  }

  private async connect(server: string): Promise<Open> {
    const spec = this.specFor(server);
    if (spec === undefined) throw new McpError('not_connected', `${server} is not a connector of this agent`);
    if (spec === 'not_signed_in') throw new McpError('auth', `${server} is not signed in`);
    const transport = this.opener(spec);
    const stderr: string[] = [];
    transport.stderr?.on('data', (chunk: Buffer) => {
      stderr.push(chunk.toString());
      if (stderr.length > 40) stderr.shift();
    });
    const client = new Client({ name: 'agentlab-watch', version: '1' });
    const opened: Open = { client, stderr, used: Date.now(), keepUntil: 0 };
    client.onclose = () => {
      this.open.delete(server);
    };
    try {
      await withTimeout(client.connect(transport, { timeout: TIMES.connectMs }), TIMES.connectMs, () =>
        `no answer in ${TIMES.connectMs / 1000}s ${said(stderr)}`.trim(),
      );
    } catch (error) {
      await client.close().catch(() => undefined);
      throw classify(server, error, stderr);
    }
    this.sweep();
    return opened;
  }

  private get(server: string): Promise<Open> {
    let got = this.open.get(server);
    if (!got) {
      got = this.connect(server);
      this.open.set(server, got);
      got.catch(() => this.open.delete(server));
    }
    return got;
  }

  async tools(server: string, keepMs = 0): Promise<Tool[]> {
    const o = await this.get(server);
    o.used = Date.now();
    o.keepUntil = Math.max(o.keepUntil, o.used + keepMs);
    const tools: Tool[] = [];
    try {
      let cursor: string | undefined;
      do {
        const page = await o.client.listTools(cursor ? { cursor } : {}, { timeout: TIMES.callMs });
        tools.push(...(page.tools as Tool[]));
        cursor = page.nextCursor;
      } while (cursor);
    } catch (error) {
      await this.drop(server);
      throw classify(server, error, o.stderr);
    }
    return tools;
  }

  async call(server: string, tool: string, args: Record<string, unknown>): Promise<Answer> {
    const o = await this.get(server);
    o.used = Date.now();
    try {
      return (await o.client.callTool({ name: tool, arguments: args }, undefined, { timeout: TIMES.callMs })) as Answer;
    } catch (error) {
      await this.drop(server);
      throw classify(server, error, o.stderr);
    }
  }

  private async drop(server: string): Promise<void> {
    const got = this.open.get(server);
    this.open.delete(server);
    const o = await got?.catch(() => undefined);
    await o?.client.close().catch(() => undefined);
  }

  // Connectors unused for idleMs are closed.
  private sweep(): void {
    this.stopTicks ??= this.ticks(() => {
      for (const [server, got] of this.open) {
        void got
          .then((o) => (Date.now() - o.used > TIMES.idleMs && Date.now() > o.keepUntil ? this.drop(server) : undefined))
          .catch(() => undefined);
      }
    }, TIMES.idleMs);
  }

  async close(): Promise<void> {
    this.stopTicks?.();
    this.stopTicks = undefined;
    await Promise.all([...this.open.keys()].map((s) => this.drop(s)));
  }
}

function said(stderr: string[]): string {
  return stderr.join('').slice(-400).trim();
}

function classify(server: string, error: unknown, stderr: string[]): McpError {
  if (error instanceof McpError) return error;
  const why = errorText(error);
  const log = said(stderr);
  if (AUTH_WORDS.test(log) || AUTH_WORDS.test(why)) {
    return new McpError('auth', `${server} needs a new sign-in${log ? `: ${log.split('\n').at(-1) ?? ''}` : ''}`);
  }
  return new McpError('down', `${server} did not answer: ${why}${log ? ` (${log.split('\n').at(-1) ?? ''})` : ''}`);
}
