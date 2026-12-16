// The owner's env vars for this agent (~/.config/agent/env, 0600), sourced by every agent bash via
// /etc/agent/load-env.sh.
import { readText } from '@agentlab/platform/files';
import { writeText } from '@/core/files.ts';
import { shQuote } from '@/core/shell.ts';

const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const LINE = /^export ([A-Za-z_][A-Za-z0-9_]*)='(.*)'$/;
const HEAD = '# Managed by the Accounts page. One variable per line; values are single-quoted.\n';
const PROTECTED = new Set([
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'PWD',
  'DISPLAY',
  'XDG_RUNTIME_DIR',
  'DOCKER_HOST',
  'BASH_ENV',
  'TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE',
  'TESTCONTAINERS_HOST_OVERRIDE',
  'NPM_CONFIG_PREFIX',
  'AGENT_ID',
  'AGENT_OWNER',
  'AGENTLAB_DOMAIN',
  'AGENTLAB_HUB_DOMAIN',
  'AGENTLAB_SCHEME',
  'AGENTLAB_AGENTS_PORT',
  'AGENTLAB_PAIR_HOST',
  'AGENTLAB_AUTH_MODE',
  'AGENTLAB_ISOLATION',
  'AGENTLAB_WAIT_NETWORK',
  'AGENTLAB_PUBLISHED',
  'AGENTLAB_PUBLISHED_HUB',
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
  'ANDROID_AVD_HOME',
  'IOS_ENABLED',
  'IOS_RUNTIME',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'AGENTLAB_QUEUE',
]);

export type Env = Record<string, string>;

// A plain record would drop a variable named __proto__.
function empty(): Env {
  return Object.create(null) as Env;
}

export function load(file: string): Env {
  const out = empty();
  for (const line of (readText(file) ?? '').split('\n')) {
    const m = LINE.exec(line);
    if (m?.[1] !== undefined) out[m[1]] = (m[2] ?? '').replaceAll("'\\''", "'");
  }
  return out;
}

export function save(file: string, env: Env): void {
  const lines = Object.keys(env)
    .sort()
    .map((k) => `export ${k}=${shQuote(env[k] ?? '')}\n`);
  writeText(file, HEAD + lines.join(''), 0o600);
}

// '' if the name may be set, else why not.
export function check(key: string): string {
  if (!KEY.test(key)) return `"${key}" is not a valid name (letters, digits, underscore; not starting with a digit).`;
  if (PROTECTED.has(key.toUpperCase())) return `${key} is managed by the system and can't be changed here.`;
  return '';
}

// Pasted .env text: the variables it sets and what was skipped.
export function parse(text: string): { env: Env; errors: string[] } {
  const env = empty();
  const errors: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([^=\s]+)\s*=\s*(.*)$/.exec(line);
    if (!m) {
      errors.push(`skipped: ${line.slice(0, 40)}`);
      continue;
    }
    const key = m[1] ?? '';
    let value = m[2] ?? '';
    const quoted = (q: string): boolean => value.startsWith(q) && value.endsWith(q);
    if (value.length >= 2 && (quoted('"') || quoted("'"))) {
      value = value.slice(1, -1);
    }
    const why = check(key);
    if (why) errors.push(why);
    else env[key] = value;
  }
  return { env, errors };
}

export function masked(file: string): Record<string, { masked: string; length: number }> {
  const out = Object.create(null) as Record<string, { masked: string; length: number }>;
  for (const [k, v] of Object.entries(load(file))) {
    out[k] = { masked: v.length > 8 ? `…${v.slice(-4)}` : '•'.repeat(v.length), length: v.length };
  }
  return out;
}

export interface Applied {
  ok: boolean;
  errors: string[];
  count: number;
}

export function set(file: string, key: string, value: string): Applied {
  const env = load(file);
  const why = check(key.trim());
  if (why) return { ok: false, errors: [why], count: Object.keys(env).length };
  env[key.trim()] = value;
  save(file, env);
  return { ok: true, errors: [], count: Object.keys(env).length };
}

export function remove(file: string, key: string): Applied {
  const env = load(file);
  delete env[key.trim()];
  save(file, env);
  return { ok: true, errors: [], count: Object.keys(env).length };
}

export function importText(file: string, text: string): Applied {
  const env = load(file);
  const parsed = parse(text);
  Object.assign(env, parsed.env);
  save(file, env);
  return { ok: parsed.errors.length === 0, errors: parsed.errors, count: Object.keys(env).length };
}
