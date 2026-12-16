// Shared fixtures of agentctl's tests: the small cluster.toml most cases start from, and ways to resolve it.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import * as config from '#tests/agentctl/support/config.ts';
import { Failed, OUT } from '#agentctl/src/core/util.ts';

export const REPO = resolvePath(import.meta.dir, '..', '..', '..');
export const EXAMPLE = join(REPO, 'cluster.example.toml');

export const BASE = `
[cluster]
name = "test"
domain = "agents.example.com"
hub_domain = "agents-hub.example.com"
data = "/srv/agentlab"
deploy = "compose"

[auth]
mode = "cloudflare-access"
admins = ["boss@example.com"]

[auth.cloudflare]
team = "example"

[[agents]]
id = "sara"
owner = "sara@example.com"

[[agents]]
id = "omar"
owner = "omar@example.com"
`;

// public hostnames behind the sign-in page (pair hosts need it); BASE is the default, private network
export const PUBLIC = BASE.replace('team = "example"', 'team = "example"\nnetwork = "public"');
export const ONE = BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"').replace(
  'mode = "cloudflare-access"',
  'mode = "tailscale"',
);
// two people on a NetBird network: the edge on this machine's NetBird address, peers in `agentlab-users` may sign in
export const NETBIRD = `${BASE.replace('mode = "cloudflare-access"', 'mode = "netbird"').replace(
  'hub_domain = "agents-hub.example.com"\n',
  '',
)}
[auth.netbird]
address = "100.64.1.5"
users_group = "agentlab-users"
`;
export const HTTPS = BASE.replace('team = "example"', 'team = "example"\nhttps = true');

export type Sections = Record<string, unknown>; // 'section__key' -> value

// The parsed TOML with `section__key` values set on top.
export function raw(text: string = BASE, sections: Sections = {}): Record<string, unknown> {
  const data = Bun.TOML.parse(text) as Record<string, Record<string, unknown>>;
  for (const [path, value] of Object.entries(sections)) {
    const [section = '', key = ''] = path.split('__');
    data[section] ??= {};
    data[section][key] = value;
  }
  return data;
}

// `resolve` (the config resolved) and `problems` (its problems as one message, '' when it resolves) on a machine that
// answers what `host` names: this machine's RAM and no MagicDNS otherwise.
export function configOn(host: Partial<config.ConfigHost> = {}) {
  const plain = config.plainConfig(host);
  const resolveOn = (text: string = BASE, sections: Sections = {}, previous?: Record<string, number>): config.Cluster =>
    plain.resolve(raw(text, sections), previous);
  const problemsOn = (text: string = BASE, sections: Sections = {}): string => {
    try {
      resolveOn(text, sections);
    } catch (error) {
      if (error instanceof Failed) return error.message;
      throw error;
    }
    return '';
  };
  return { resolve: resolveOn, problems: problemsOn };
}

export const { resolve, problems } = configOn();

// One companion as the config resolves it, on BASE's agent `agent`.
export function companion(name: string, agent = 'sara'): config.CompanionCfg {
  const found = resolve(`${BASE}\n[[companions]]\nname = "${name}"\nagent = "${agent}"\n`).companions[0];
  if (!found) throw new Error(`companion ${name} did not resolve`);
  return found;
}

// A fresh temporary folder, removed by the returned function.
export function tempDir(prefix = 'agentctl-test-'): [string, () => void] {
  const d = mkdtempSync(join(tmpdir(), prefix));
  return [
    d,
    () => {
      rmSync(d, { recursive: true, force: true });
    },
  ];
}

// The host's API for activity-log lines (<data>/hub/host.sock), as far as agentctl uses it: each line it is sent is
// written to <data>/hub/watch/events.jsonl as the host would. Call the returned function to stop it.
export function hostEvents(data: string): () => Promise<void> {
  mkdirSync(join(data, 'hub', 'watch'), { recursive: true });
  const log = join(data, 'hub', 'watch', 'events.jsonl');
  const server = Bun.serve({
    unix: join(data, 'hub', 'host.sock'),
    fetch: async (request) => {
      const event = (await request.json()) as Record<string, unknown>;
      appendFileSync(log, `${JSON.stringify({ at: Date.now() / 1000, detail: '', ok: true, ...event })}\n`);
      return Response.json({ ok: true });
    },
  });
  return () => server.stop(true);
}

// Quiet output that tests can read: say/warn collect into OUT instead of printing.
export function quiet(): void {
  OUT.reset();
  OUT.json = true;
}

// A value deep inside a rendered document (objects by key, arrays by index); undefined when the path isn't there.
export function at(doc: unknown, ...path: (string | number)[]): unknown {
  let v: unknown = doc;
  for (const key of path) {
    if (typeof v !== 'object' || v === null) return undefined;
    v = (v as Record<string | number, unknown>)[key];
  }
  return v;
}

export function byId<T extends { id: string }>(items: T[]): Record<string, T> {
  return Object.fromEntries(items.map((i) => [i.id, i]));
}
