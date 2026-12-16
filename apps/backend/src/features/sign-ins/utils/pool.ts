// This agent's own account pool: a TeamClaude proxy on loopback that rotates Claude Code and Codex across the owner's
// accounts. Claude and Codex are pointed at it only while it holds an account for them; otherwise they go direct.
// Every edit of a tool's own file leaves alone what the owner set there themselves.
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { z } from 'zod';
import type { Flow, Pool, PoolAccount } from '@agentlab/core/accounts';
import type { Ctx } from '@/core/agent-ctx.ts';
import { readJsonLoose, readText } from '@agentlab/platform/files';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { pathExists, writeText } from '@/core/files.ts';
import { shQuote } from '@/core/shell.ts';
import { supervise } from '@/core/supervisor.ts';
import { sessionName } from '@/core/utils/logins.ts';

export const PORT = 3456;
export const URL = `http://127.0.0.1:${PORT}`;
export const PROVIDER = 'agentlab_pool'; // Codex's model_providers key
export const T3_SOURCE = 'agentlab-pool'; // T3's usageLimitSources key
const CODEX_LINE = `model_provider = "${PROVIDER}"  # agentlab-pool`;
const CODEX_BLOCK = /\n*# BEGIN agentlab-pool\n[\s\S]*?# END agentlab-pool\n?/g;
// What the pool needs; everything else in the file is TeamClaude's own.
const SETTINGS: Record<string, unknown> = { host: '127.0.0.1', port: PORT, cliproxyApi: 'read' };
// Updates come from tools.sh; the probe keeps idle accounts' bars current; pooled quota headers keep Claude Code and T3
// from warning about (or pausing on) one account's limit while another can still take over.
const TOP: Record<string, unknown> = { autoUpdate: false, quotaProbeSeconds: 300, poolQuotaHeaders: true };

export const FLOWS: Record<string, { name: string; provider: string; login: string; hint: string }> = {
  'pool-claude': {
    name: 'Claude',
    provider: 'claude',
    login: 'agent-teamclaude login --token',
    hint: 'Sign in with the Claude account to add. The page then shows a code: paste it below.',
  },
  'pool-codex': {
    name: 'Codex',
    provider: 'codex',
    login: 'agent-teamclaude login --codex --no-browser',
    hint: 'Sign in with the ChatGPT account to add.',
  },
};
const DONE = /^Saved to /m;
const URL_RE = /https:\/\/\S+/;

type Json = Record<string, unknown>;
type Provider = 'claude' | 'codex';

export interface Account {
  name: string;
  provider: Provider;
  disabled: boolean;
}

// 'codex' or 'claude' (TeamClaude's config leaves Claude's out; its status calls it 'anthropic').
export function provider(a: Json): Provider {
  return a['provider'] === 'codex' ? 'codex' : 'claude';
}

function rows(config: unknown): Json[] {
  const accts = isRecord(config) ? config['accounts'] : undefined;
  return Array.isArray(accts) ? accts.filter(isRecord).filter((a) => (a['type'] ?? 'oauth') === 'oauth') : [];
}

export function accounts(config: unknown): Account[] {
  return rows(config).map((a) => ({ name: str(a['name']), provider: provider(a), disabled: Boolean(a['disabled']) }));
}

// A provider goes through the pool while it has an enabled account.
export function wanted(accts: { provider: Provider; disabled: boolean }[]): { claude: boolean; codex: boolean } {
  const on = new Set(accts.filter((a) => !a.disabled).map((a) => a.provider));
  return { claude: on.has('claude'), codex: on.has('codex') };
}

// TeamClaude's config with the pool's settings in place.
export function seedConfig(config: unknown): { config: Json; changed: boolean } {
  const out: Json = isRecord(config) ? { ...config } : {};
  const proxy: Json = isRecord(out['proxy']) ? { ...out['proxy'] } : {};
  let changed = false;
  for (const [k, v] of Object.entries(SETTINGS)) {
    if (proxy[k] !== v) {
      proxy[k] = v;
      changed = true;
    }
  }
  if (!proxy['apiKey']) {
    // T3's usage source needs a key; TeamClaude only makes one in a config it creates
    proxy['apiKey'] = `tc-${randomBytes(24).toString('base64url')}`;
    changed = true;
  }
  for (const [k, v] of Object.entries(TOP)) {
    if (!(k in out)) {
      out[k] = v;
      changed = true;
    }
  }
  out['proxy'] = proxy;
  if (!('accounts' in out)) out['accounts'] = [];
  return { config: out, changed };
}

// ~/.claude/settings.json with env.ANTHROPIC_BASE_URL on the pool (on) or without our value; undefined: no change
// (already right, or the owner points Claude elsewhere).
export function claudeSettings(settings: unknown, on: boolean): Json | undefined {
  const out: Json = isRecord(settings) ? { ...settings } : {};
  const env: Json = isRecord(out['env']) ? { ...out['env'] } : {};
  const current = env['ANTHROPIC_BASE_URL'];
  if (on && current === undefined) env['ANTHROPIC_BASE_URL'] = URL;
  else if (!on && current === URL) delete env['ANTHROPIC_BASE_URL'];
  else return undefined;
  if (Object.keys(env).length) out['env'] = env;
  else delete out['env'];
  return out;
}

// Codex's config.toml routed through the pool (on) or not; undefined when unchanged or not ours to change. Throws
// when the result would not be TOML Codex can read.
export function codexConfig(text: string, on: boolean): string | undefined {
  const lines = text.split('\n').filter((line) => line !== CODEX_LINE);
  const base = lines.join('\n').replace(CODEX_BLOCK, '').trim();
  let next: string;
  if (on) {
    if (/^model_provider\s*=/m.test(base)) return undefined; // the owner picked a provider of their own
    const block =
      `# BEGIN agentlab-pool\n[model_providers.${PROVIDER}]\nname = "Account pool"\n` +
      `base_url = "${URL}/backend-api/codex"\nwire_api = "responses"\n# END agentlab-pool\n`;
    next = base ? `${CODEX_LINE}\n${base}\n\n${block}` : `${CODEX_LINE}\n\n${block}`;
  } else {
    next = base ? `${base}\n` : '';
  }
  if (next.trim() === text.trim()) return undefined;
  Bun.TOML.parse(next); // never write a config Codex can't read
  return next;
}

// The management key T3 keeps for our source: it moves it to its secret store and masks it in settings.json.
export function t3StoredKey(secrets: string): string {
  const name = Buffer.from(T3_SOURCE).toString('base64url');
  return readText(join(secrets, `usage-limit-source-${name}.bin`)) ?? '';
}

// T3's settings with the pool as a usage source (its quota bars) or without it; undefined: no change. stored: the key
// T3 already holds for it (then its masked copy in settings.json counts as this key).
export function t3Settings(settings: unknown, on: boolean, key = '', stored = ''): Json | undefined {
  const out: Json = isRecord(settings) ? { ...settings } : {};
  const sources: Json = isRecord(out['usageLimitSources']) ? { ...out['usageLimitSources'] } : {};
  const source = { kind: 'cliproxy', label: 'Account pool', url: URL, managementKey: key, enabled: true };
  const current: Json = isRecord(sources[T3_SOURCE]) ? { ...sources[T3_SOURCE] } : {};
  if (Object.keys(current).length && stored && stored === key) current['managementKey'] = key;
  if (on && !Bun.deepEquals(current, source)) sources[T3_SOURCE] = source;
  else if (!on && T3_SOURCE in sources) delete sources[T3_SOURCE];
  else return undefined;
  out['usageLimitSources'] = sources;
  return out;
}

function saveJson(path: string, data: unknown): void {
  writeText(path, `${JSON.stringify(data, null, 2)}\n`);
}

// Missing, or JSON: an unreadable file of a tool's is left alone.
function readable(path: string): boolean {
  return !pathExists(path) || readJsonLoose(path) !== undefined;
}

let syncing: Promise<void> = Promise.resolve();

// The proxy and every client's config in line with the configured accounts (one sync at a time).
export function sync(ctx: Ctx): Promise<void> {
  const next = syncing.then(() => syncNow(ctx));
  syncing = next.catch(() => undefined);
  return next;
}

async function syncNow(ctx: Ctx): Promise<void> {
  const p = ctx.paths;
  const seeded = seedConfig(readJsonLoose(p.teamclaude));
  if (seeded.changed) saveJson(p.teamclaude, seeded.config);
  const accts = accounts(seeded.config);
  const on = wanted(accts);
  await supervise(ctx, 'pool', accts.length > 0);
  if (readable(p.claudeSettings)) {
    const next = claudeSettings(readJsonLoose(p.claudeSettings), on.claude);
    if (next) saveJson(p.claudeSettings, next);
  }
  try {
    const next = codexConfig(readText(p.codexConfig) ?? '', on.codex);
    if (next !== undefined) writeText(p.codexConfig, next);
  } catch {
    // Codex's config is broken already; agent-config reports that at start
  }
  if (pathExists(dirname(p.t3Settings)) && readable(p.t3Settings)) {
    const proxy = seeded.config['proxy'];
    const key = isRecord(proxy) ? str(proxy['apiKey']) : '';
    const next = t3Settings(readJsonLoose(p.t3Settings), accts.length > 0, key, t3StoredKey(p.t3Secrets));
    if (next) saveJson(p.t3Settings, next);
  }
}

// A window's reset is epoch ms here; the Accounts page's wire says seconds (page.ts).
function window(label: string, ratio: unknown, resetMs: unknown) {
  if (typeof ratio !== 'number') return undefined;
  const reset = typeof resetMs === 'number' && resetMs ? resetMs : null;
  return { label, used: Math.round(ratio * 1000) / 10, resetsAt: reset };
}

export function row(a: Json, current: Json): z.infer<typeof PoolAccount> {
  const q = isRecord(a['quota']) ? a['quota'] : {};
  const windows = [
    window('5 hours', q['unified5h'], q['unified5hReset']),
    window('Week', q['unified7d'], q['unified7dReset']),
    window('Fable week', q['unified7dFable'], q['unified7dFableReset']),
  ].filter((w) => w !== undefined);
  const err = isRecord(a['errorReason']) ? a['errorReason'] : {};
  const problem = a['status'] === 'error' ? str(err['detail']) || 'Needs a new sign-in.' : '';
  const name = str(a['name']);
  return {
    name,
    provider: provider(a),
    disabled: Boolean(a['disabled']),
    current: name !== '' && name === current[str(a['provider'])],
    problem,
    resting: problem || a['disabled'] ? '' : str(a['unavailable']),
    windows,
  };
}

async function flow(ctx: Ctx, key: string): Promise<Flow> {
  const spec = FLOWS[key];
  const active = await ctx.logins.sessions.active(key);
  const screen = active ? await ctx.logins.sessions.screen(key) : '';
  const done = DONE.test(screen);
  if (done) ctx.logins.finished(key);
  const seen = (URL_RE.exec(screen)?.[0] ?? '').replace(/[.,)]+$/, '');
  return {
    key,
    name: spec?.name ?? key,
    hint: spec?.hint ?? '',
    mode: 'default',
    signedIn: false,
    detail: '',
    active,
    url: active ? ctx.logins.link(key, seen) : '',
    code: '',
    done,
    screen: screen.slice(-4000),
  };
}

// Accounts with their quota (live from the proxy, or from the config while it is down) and any sign-in.
export async function state(ctx: Ctx): Promise<z.infer<typeof Pool>> {
  const flows = await Promise.all(Object.keys(FLOWS).map((k) => flow(ctx, k)));
  if (flows.some((f) => f.done)) {
    void sync(ctx).catch((e: unknown) => {
      ctx.log.warn('pool sync failed:', e);
    });
  }
  let status: Json | undefined;
  try {
    const res = await ctx.fetch(`${URL}/teamclaude/status`, { signal: AbortSignal.timeout(5000) });
    const body: unknown = res.ok ? await res.json() : undefined;
    status = isRecord(body) ? body : undefined;
  } catch {
    status = undefined;
  }
  const list = status
    ? rows(status).map((a) => row(a, isRecord(status['currentAccounts']) ? status['currentAccounts'] : {}))
    : accounts(readJsonLoose(ctx.paths.teamclaude)).map((a) => ({
        ...a,
        current: false,
        problem: '',
        resting: '',
        windows: [],
      }));
  return { running: Boolean(status), routes: wanted(list), accounts: list, flows };
}

// When the pool can serve Claude again (epoch ms) while every Claude account in it rests at a usage limit, the earliest
// reset of the windows that hold each one; `now` plus a minute when none says. undefined: one can serve now, or no
// Claude account is pooled.
export function claudeFreeAt(list: z.infer<typeof PoolAccount>[], now: number): number | undefined {
  const usable = list.filter((a) => a.provider === 'claude' && !a.disabled && !a.problem);
  if (!usable.length || usable.some((a) => !a.resting)) return undefined;
  const frees = usable.map((a) => {
    const full = a.windows.filter((w) => w.used >= 100 && w.resetsAt);
    return full.length ? Math.max(...full.map((w) => w.resetsAt ?? 0)) : undefined;
  });
  const known = frees.filter((t): t is number => t !== undefined && t > now);
  return known.length ? Math.min(...known) : now + MINUTE_MS;
}

// claudeFreeAt, read live from the pool (undefined while it is down).
export async function freeAt(ctx: Ctx): Promise<number | undefined> {
  try {
    const res = await ctx.fetch(`${URL}/teamclaude/status`, { signal: AbortSignal.timeout(5000) });
    const body: unknown = res.ok ? await res.json() : undefined;
    if (!isRecord(body)) return undefined;
    const current = isRecord(body['currentAccounts']) ? body['currentAccounts'] : {};
    return claudeFreeAt(
      rows(body).map((a) => row(a, current)),
      ctx.now(),
    );
  } catch {
    return undefined;
  }
}

export class Refused extends Error {}

// '' or a message to show; an unknown action or target throws Refused.
export async function act(ctx: Ctx, action: string, target: string, text: (key: string) => string): Promise<string> {
  if (action === 'pool-add') {
    const spec = Object.hasOwn(FLOWS, target) ? FLOWS[target] : undefined;
    if (!spec) throw new Refused('Unknown provider.');
    for (const other of Object.keys(FLOWS)) await ctx.logins.stop(other);
    await ctx.logins.start(target, spec.login);
    return '';
  }
  if (action === 'pool-send' || action === 'pool-stop' || action === 'pool-key') {
    if (!Object.hasOwn(FLOWS, target)) throw new Refused('Unknown provider.');
    if (action === 'pool-send') await ctx.logins.sessions.type(target, text('text'));
    else if (action === 'pool-key') {
      if (['Enter', 'Up', 'Down', 'Escape'].includes(text('key'))) {
        await ctx.sh.exec(['tmux', 'send-keys', '-t', sessionName(target), text('key')]);
      }
    } else {
      await ctx.logins.stop(target);
      await sync(ctx);
    }
    return '';
  }
  if (!accounts(readJsonLoose(ctx.paths.teamclaude)).some((a) => a.name === target))
    throw new Refused('Unknown account.');
  const commands: Record<string, string> = {
    'pool-remove': `agent-teamclaude remove ${shQuote(target)}`,
    'pool-disable': `agent-teamclaude disable ${shQuote(target)}`,
    'pool-enable': `agent-teamclaude enable ${shQuote(target)}`,
    'pool-first': `agent-teamclaude priority ${shQuote(target)} --first`,
  };
  const cmd = commands[action];
  if (!cmd) throw new Refused('Unknown action.');
  const r = await ctx.sh.run(cmd, 60_000);
  await sync(ctx);
  return r.code === 0 ? '' : `TeamClaude refused: ${r.out.slice(-300)}`;
}
