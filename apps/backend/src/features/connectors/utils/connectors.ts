// MCP connectors for Claude Code and Codex, both called over HTTP with no process of their own. OAuth servers share one
// sign-in, mcp-remote's (its token in ~/.mcp-auth): image/connector-headers prints it when a chat connects and again when
// the server refuses it. Token servers (GitHub's) have the token as a header.
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import type { LoginState } from '@agentlab/core/accounts';
import { CONNECTOR_NAME } from '@agentlab/core/local-rules';
import type { Ctx } from '@/core/agent-ctx.ts';
import { readJsonLoose, readText } from '@agentlab/platform/files';
import { isRecord } from '@agentlab/platform/utils/json';
import { isPrivateAddress } from '@agentlab/platform/utils/address';
import { removeTree, statOf, writeText } from '@/core/files.ts';
import { shQuote } from '@/core/shell.ts';

export const GITHUB_MCP = 'https://api.githubcopilot.com/mcp/';
export const CATALOG: Record<string, { name: string; url: string; what: string }> = {
  linear: { name: 'Linear', url: 'https://mcp.linear.app/mcp', what: 'Issues, projects, comments' },
  sentry: { name: 'Sentry', url: 'https://mcp.sentry.dev/mcp', what: 'Errors, issues, releases' },
  notion: { name: 'Notion', url: 'https://mcp.notion.com/mcp', what: 'Pages and databases' },
  atlassian: { name: 'Atlassian', url: 'https://mcp.atlassian.com/v1/mcp', what: 'Jira and Confluence' },
  vercel: { name: 'Vercel', url: 'https://mcp.vercel.com', what: 'Projects, deployments, logs' },
  axiom: { name: 'Axiom', url: 'https://mcp.axiom.co/mcp', what: 'Logs, traces, datasets (APL queries)' },
  posthog: {
    name: 'PostHog',
    url: 'https://mcp.posthog.com/mcp',
    what: 'Product analytics, flags, experiments (US or EU, by account)',
  },
};
export const NAME = CONNECTOR_NAME;
export const RESERVED = new Set(['playwright', 'github', 'code', 'docket', 'channels']); // code mode's, Docket's, the channels tools
export const LOCAL_CALLBACK = /^(https?:\/\/)?(localhost|127\.0\.0\.1):\d+\/\S+$/;
const URL_RE = /https:\/\/\S+/g;
const CODEX_BLOCK = /\n?# BEGIN agent-connections[\s\S]*?# END agent-connections\n?/g;

// shared: an OAuth server signed in through mcp-remote, with `command` (commandOf) once it is registered with Claude and
// Codex (only when signed in: a registered one signed out would fail in every chat they open); header: a token server's
// Authorization header; oauth: from before the shared sign-in (migrate() converts it)
export interface Stored {
  url: string;
  shared?: boolean;
  command?: string;
  header?: string;
  who?: string;
  oauth?: boolean;
}

export type Store = Record<string, Stored>;

export function load(ctx: Ctx): Store {
  const got = readJsonLoose(ctx.paths.mcpStore);
  const out: Store = {};
  if (!isRecord(got)) return out;
  for (const [name, s] of Object.entries(got)) {
    if (!isRecord(s) || typeof s['url'] !== 'string') continue;
    const kept: Stored = { url: s['url'] };
    if (s['shared'] === true) kept.shared = true;
    if (typeof s['command'] === 'string') kept.command = s['command'];
    if (typeof s['header'] === 'string') kept.header = s['header'];
    if (typeof s['who'] === 'string') kept.who = s['who'];
    if (s['oauth'] === true) kept.oauth = true;
    out[name] = kept;
  }
  return out;
}

export function save(ctx: Ctx, store: Store): void {
  writeText(ctx.paths.mcpStore, JSON.stringify(store, null, 1), 0o600); // it holds the connectors' tokens
  writeCodexBlock(ctx, store);
}

// What a chat reaches an OAuth server with: the header script, or mcp-remote for a server on the older SSE transport,
// which Codex can't call.
function commandOf(ctx: Ctx, url: string): string {
  return /\/sse\/?$/.test(url) ? ctx.paths.mcpRemote : ctx.paths.connectorHeaders;
}

const headersCommand = (ctx: Ctx, url: string): string => `sh ${ctx.paths.connectorHeaders} ${shQuote(url)}`;

export function writeCodexBlock(ctx: Ctx, store: Store): void {
  const text = (readText(ctx.paths.codexConfig) ?? '').replace(CODEX_BLOCK, '\n');
  const block = ['# BEGIN agent-connections (managed by the Accounts page; edits are overwritten)'];
  for (const name of Object.keys(store).sort()) {
    const s = store[name];
    if (!s || (s.shared && !s.command)) continue; // signed out: Codex does not know it yet
    block.push(`[mcp_servers.${name}]`);
    if (s.shared && s.command === ctx.paths.connectorHeaders) {
      block.push(
        `url = ${JSON.stringify(s.url)}`,
        `http_headers_helper = ${JSON.stringify(headersCommand(ctx, s.url))}`,
        'startup_timeout_sec = 60',
      );
    } else if (s.shared) {
      block.push(
        `command = ${JSON.stringify(ctx.paths.mcpRemote)}`,
        `args = ${JSON.stringify([s.url])}`,
        'startup_timeout_sec = 60',
      );
    } else {
      block.push(
        `url = ${JSON.stringify(s.url)}`,
        `http_headers = { "Authorization" = ${JSON.stringify(s.header ?? '')} }`,
      );
    }
    block.push('');
  }
  block.push('# END agent-connections');
  writeText(ctx.paths.codexConfig, `${text.trimEnd()}\n\n${block.join('\n')}\n`);
}

async function claudeAdd(ctx: Ctx, name: string, cfg: unknown): Promise<{ ok: boolean; out: string }> {
  await ctx.sh.run(`claude mcp remove ${name} -s user`);
  const r = await ctx.sh.run(`claude mcp add-json ${name} ${shQuote(JSON.stringify(cfg))} -s user`);
  return { ok: r.code === 0, out: r.out };
}

export function registerToken(ctx: Ctx, name: string, url: string, header: string, who: string) {
  const store = load(ctx);
  store[name] = { url, header, who };
  save(ctx, store);
  return claudeAdd(ctx, name, { type: 'http', url, headers: { Authorization: header } });
}

export async function unregister(ctx: Ctx, name: string): Promise<void> {
  const store = load(ctx);
  delete store[name];
  save(ctx, store);
  await ctx.sh.run(`claude mcp remove ${name} -s user`);
}

// An OAuth connector is kept; Claude and Codex learn it once it is signed in (register), so a chat they open never starts
// a sign-in of its own for it. One already signed in (its token is still in ~/.mcp-auth) is registered at once.
export async function addShared(ctx: Ctx, name: string, url: string): Promise<{ ok: boolean; out: string }> {
  const store = load(ctx);
  store[name] = { url, shared: true };
  save(ctx, store);
  return signedIn(ctx, name) ? register(ctx, name) : { ok: true, out: '' };
}

export async function register(ctx: Ctx, name: string): Promise<{ ok: boolean; out: string }> {
  const store = load(ctx);
  const s = store[name];
  if (!s?.shared) return { ok: true, out: '' };
  const command = commandOf(ctx, s.url);
  store[name] = { ...s, command };
  save(ctx, store);
  if (command !== ctx.paths.connectorHeaders) return claudeAdd(ctx, name, { type: 'stdio', command, args: [s.url] });
  await codexLogout(ctx, name);
  return claudeAdd(ctx, name, { type: 'http', url: s.url, headersHelper: headersCommand(ctx, s.url) });
}

// Codex uses a sign-in of its own (even an expired one) over the header script, so an old one is cleared. It finds the
// sign-in by the server's address, so its config has to have the connector; `file`: there is no keyring here.
async function codexLogout(ctx: Ctx, name: string): Promise<void> {
  await ctx.sh.run(`codex -c mcp_oauth_credentials_store='"file"' mcp logout ${name}`);
}

// A sign-in that just finished: the connector is registered and its attempts' files (their verifiers) are cleared.
export async function finishLogin(ctx: Ctx, name: string): Promise<void> {
  const s = load(ctx)[name];
  if (!s?.shared || !signedIn(ctx, name)) return;
  if (s.command !== commandOf(ctx, s.url)) await register(ctx, name);
  clearAttempts(ctx, s.url, 0);
}

// ok: it answered the handshake (any 2xx); refused: it turned the token down; offline: nothing answered (the computer is
// off, the tunnel stopped, or a gateway has nothing behind it: 502-504); { status }: it answered with another error.
export type Reach = 'ok' | 'refused' | 'offline' | { readonly status: number };

const GATEWAY_DOWN = new Set([502, 503, 504]);

export async function tokenWorks(ctx: Ctx, url: string, header: string): Promise<boolean> {
  return (await reach(ctx, url, header)) === 'ok';
}

export async function reach(ctx: Ctx, url: string, header: string, ms = 15_000): Promise<Reach> {
  const body = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'accounts-check', version: '1' } },
  };
  try {
    const res = await ctx.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: header,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
    });
    await res.body?.cancel();
    if (res.status >= 200 && res.status < 300) return 'ok';
    if (res.status === 401 || res.status === 403) return 'refused';
    return GATEWAY_DOWN.has(res.status) ? 'offline' : { status: res.status };
  } catch {
    return 'offline';
  }
}

// mcp-remote keeps a server's sign-in as ~/.mcp-auth/mcp-remote-<version>/<md5 of its url>_*.
export function tokenFiles(ctx: Ctx, url: string): string[] {
  const key = createHash('md5').update(url).digest('hex');
  const glob = new Bun.Glob(`mcp-remote-*/${key}_*`);
  try {
    return [...glob.scanSync({ cwd: ctx.paths.mcpAuth, onlyFiles: true })].map((f) => join(ctx.paths.mcpAuth, f));
  } catch {
    return [];
  }
}

export function signedIn(ctx: Ctx, name: string): boolean {
  const s = load(ctx)[name];
  return s !== undefined && tokenFiles(ctx, s.url).some((f) => f.endsWith('_tokens.json'));
}

// Set up to be used: an OAuth one signed in, or the owner's own token one (GitHub's counts as a sign-in of its own).
export function connected(ctx: Ctx, name: string): boolean {
  const s = load(ctx)[name];
  return s !== undefined && ((Boolean(s.header) && name !== 'github') || signedIn(ctx, name));
}

export function flowOf(name: string): string {
  return `mcp-${name}`;
}

// mcp-remote files each sign-in attempt's PKCE verifier and discovery next to the tokens, and itself drops the ones
// older than this when it starts another.
export const ATTEMPT_MAX_AGE_MS = 10 * 60_000;
const ATTEMPT_FILE = /_(code_verifier|discovery_state)_/;

// The files of sign-in attempts older than `olderThanMs` (all with 0); the tokens and the client info are never touched.
export function clearAttempts(ctx: Ctx, url: string, olderThanMs: number): void {
  const now = ctx.now();
  for (const f of tokenFiles(ctx, url)) {
    if (!ATTEMPT_FILE.test(basename(f))) continue;
    if (olderThanMs > 0 && now - statOf(f).mtimeMs < olderThanMs) continue;
    removeTree(f);
  }
}

// A sign-in under way: its session is open and its screen has not said it finished.
async function pending(ctx: Ctx, name: string): Promise<boolean> {
  const flow = flowOf(name);
  if (!(await ctx.logins.sessions.active(flow))) return false;
  return !(await ctx.logins.sessions.screen(flow)).includes('[login finished]');
}

// One sign-in attempt at a time: one still pending is the one the sheet follows (a second tap, a reopened sheet or a
// reload starts nothing). A new attempt first clears the old ones' files. True when it started one.
export async function startLogin(ctx: Ctx, name: string): Promise<boolean> {
  if (await pending(ctx, name)) return false;
  const url = load(ctx)[name]?.url ?? '';
  clearAttempts(ctx, url, 0);
  await ctx.logins.start(flowOf(name), `BROWSER=true ${ctx.paths.mcpRemoteClient} ${shQuote(url)}`);
  return true;
}

export async function loginState(ctx: Ctx, name: string): Promise<LoginState> {
  const flow = flowOf(name);
  // the session stays open (15 minutes) after the login ends, so the sheet can show its result
  const open = await ctx.logins.sessions.active(flow);
  const screen = open ? await ctx.logins.sessions.screen(flow) : '';
  const found = [...screen.matchAll(URL_RE)].map((m) => m[0].replace(/[.,)]+$/, ''));
  // the sign-in link itself, not the auth server mcp-remote names first (https://oauth.posthog.com is empty)
  const links = found.filter((u) => u.includes('response_type='));
  const urls = links.length ? links : found.filter((u) => u.includes('authorize') || u.includes('oauth'));
  const ok = signedIn(ctx, name) && Boolean(screen);
  const finished = ok || screen.includes('[login finished]');
  if (finished) ctx.logins.finished(flow);
  if (ok) await finishLogin(ctx, name);
  // active: under way (the same meaning as pending); a finished one is not, though its session is still open
  return {
    active: open && !finished,
    url: open ? ctx.logins.link(flow, urls[0] ?? '') : '',
    finished,
    ok,
    screen: screen.slice(-3000),
  };
}

export async function remove(ctx: Ctx, name: string): Promise<void> {
  await ctx.logins.stop(flowOf(name));
  const s = load(ctx)[name];
  for (const f of s ? tokenFiles(ctx, s.url) : []) removeTree(f);
  await unregister(ctx, name);
}

export interface Server {
  name: string;
  url?: string;
  what: string;
  added: boolean;
  token?: boolean; // the owner's own server, called with the token they gave (no sign-in)
}

// The catalogue first, then the owner's own servers: OAuth ones and token ones (GitHub's has a row of its own).
export function servers(ctx: Ctx): Record<string, Server> {
  const store = load(ctx);
  const out: Record<string, Server> = {};
  for (const [k, v] of Object.entries(CATALOG)) out[k] = { ...v, added: k in store };
  for (const [k, v] of Object.entries(store)) {
    if (Object.hasOwn(out, k)) continue;
    const what = URL.canParse(v.url) ? new URL(v.url).host : '';
    if (v.shared || v.oauth) out[k] = { name: k, url: v.url, what, added: true };
    else if (v.header && k !== 'github') out[k] = { name: k, url: v.url, what, added: true, token: true };
  }
  return out;
}

// https anywhere; plain http only to a private address (written as one, so no name can point it elsewhere).
export function addressAllowed(url: string): boolean {
  if (!URL.canParse(url) || /\s/.test(url)) return false;
  const u = new URL(url);
  if (u.protocol === 'https:') return u.hostname !== '';
  if (u.protocol !== 'http:') return false;
  const host = u.hostname.replace(/^\[|\]$/g, '');

  return isPrivateAddress(host);
}

// The token as pasted: its Bearer prefix is optional; it must fit in a header.
function tokenOf(raw: string): string {
  return raw.replace(/^bearer\s+/i, '').trim();
}

// '' when it was added (an OAuth one's sign-in starts; a token one answered with it), else what is wrong.
export async function addCustom(ctx: Ctx, name: string, url: string, rawToken = ''): Promise<string> {
  if (!NAME.test(name) || RESERVED.has(name) || Object.hasOwn(CATALOG, name)) {
    return 'Name: 2-31 lowercase letters, digits or dashes, starting with a letter (not playwright, github, code, docket or channels).';
  }
  if (!addressAllowed(url)) {
    return 'The address must start with https://, or http:// with a private address (10.x, 172.16-31.x, 192.168.x, 100.64-127.x).';
  }
  const token = tokenOf(rawToken);
  if (!token) {
    const added = await addShared(ctx, name, url);
    if (!added.ok) return `Could not add ${name}: ${added.out.slice(0, 200)}`;
    await startLogin(ctx, name);
    return '';
  }
  if (!/^[!-~]{1,4096}$/.test(token)) return 'The token is one line of letters, digits and symbols, with no spaces.';
  const header = `Bearer ${token}`;
  const answer = await reach(ctx, url, header);
  if (answer === 'refused') return 'The server turned the token down: copy it again from your computer.';
  if (answer === 'offline') {
    return 'Nothing answers at that address: check that the server and the way you reach it are running, and the address ends in /mcp.';
  }
  if (typeof answer === 'object') {
    return `The server answered ${answer.status}, not as an MCP server: check the address ends in /mcp.`;
  }
  const added = await registerToken(ctx, name, url, header, '');
  if (added.ok) return '';
  await unregister(ctx, name);
  return `Could not add ${name}: ${added.out.replaceAll(token, '…').slice(0, 200)}`;
}

// Connectors from before the shared sign-in become shared ones, shared ones registered with another command (each chat's
// own mcp-remote, before the header script) are registered again, and a signed-out one is dropped from Claude and Codex;
// their sign-ins in ~/.mcp-auth stay, and the files of attempts left over (20 chats once started one each) are cleared.
export async function migrate(ctx: Ctx): Promise<void> {
  for (const [name, s] of Object.entries(load(ctx))) {
    if (s.oauth && !s.shared) {
      await ctx.sh.run(`claude mcp logout ${name}`);
      await addShared(ctx, name, s.url);
    } else if (s.shared && !signedIn(ctx, name)) {
      if (s.command) await dropRegistration(ctx, name);
    } else if (s.shared && s.command !== commandOf(ctx, s.url)) {
      await register(ctx, name);
    }
    if (s.shared) clearAttempts(ctx, s.url, ATTEMPT_MAX_AGE_MS);
  }
}

// A signed-out connector is no longer known to Claude and Codex (it stays in the store for the page to sign in).
async function dropRegistration(ctx: Ctx, name: string): Promise<void> {
  const store = load(ctx);
  const s = store[name];
  if (!s) return;
  delete s.command;
  save(ctx, store);
  await ctx.sh.run(`claude mcp remove ${name} -s user`);
}
