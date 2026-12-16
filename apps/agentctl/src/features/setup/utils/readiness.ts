// What setup and doctor check of the machine's own network and Docker, as text: the names of the checks, the script a
// throwaway container runs, how its answers read, and what each failure says and how it is fixed. The service asks the
// machine.
import type { Effect } from 'effect';
import { DAEMON_JSON } from '@/core/utils/daemon.ts';
import { SYSBOX_FOR_DOCKER, SYSBOX_VERSION } from './preflight.ts';

// Who fixes a failure: the run itself (`settle`: Docker's DNS, a stopped Docker) or an install step (Sysbox, fuse3).
export type Remedy = 'dns' | 'docker-start' | 'install';

export interface Finding {
  id: string;
  ok: boolean;
  message: string;
  // one line: what a person does, or (with a remedy) what the run does about it
  fix: string;
  level: 'error' | 'warning';
  remedy: Remedy | null;
}

export const finding = (
  id: string,
  ok: boolean,
  message: string,
  fix = '',
  level: Finding['level'] = 'error',
  remedy: Remedy | null = null,
): Finding => ({ id, ok, message, fix: ok ? '' : fix, level, remedy: ok ? null : remedy });

// A GET as the host sees it: the status that answered (any, 4xx too), or why none did.
export type HttpResult = { status: number } | { error: string };

// What the checks read of the machine; a test hands its own.
export interface ReadinessHost {
  // whether this host resolves a name
  lookup: (name: string) => Effect.Effect<boolean>;
  // a GET with a short timeout, no redirects
  get: (url: string) => Effect.Effect<HttpResult>;
  // the nameservers the host's resolver files name (/etc/resolv.conf and systemd-resolved's own list), as written
  resolverFiles: Effect.Effect<(string | undefined)[]>;
  // whether a program is on the PATH
  which: (program: string) => Effect.Effect<boolean>;
}

// Where this host must reach on 443: the downloads and images every install step fetches.
export const EGRESS: readonly [host: string, why: string][] = [
  ['github.com', 'Sysbox, Valkey and the agent image’s tools are downloaded from there'],
  ['registry-1.docker.io', 'Docker pulls the stacks’ images from there'],
];
export const DOCKER_REPO = ['download.docker.com', 'Docker itself is installed from there'] as const;
export const CLOUDFLARE_API = ['api.cloudflare.com', 'the tunnel and Access are set up through it'] as const;

// The throwaway network and the name a container resolves and fetches from (the one the image builds' packages come from).
export const NETWORK = 'agentlab-preflight';
export const PROBE_HOST = 'deb.debian.org';
export const PUBLIC_RESOLVERS = ['1.1.1.1', '8.8.8.8'];

// Run by sh in a container of the Valkey image (alpine: busybox getent, wget, nslookup): $1 is the name, the rest are
// resolvers to try one by one. Prints dns=, https=, http= and a resolver= line for each resolver that answered.
export const PROBE_SCRIPT = [
  'host=$1; shift',
  'if timeout 10 getent hosts "$host" >/dev/null 2>&1; then echo dns=ok; else echo dns=fail; fi',
  'if timeout 15 wget -q -O /dev/null "https://$host/" 2>/dev/null; then echo https=ok; else echo https=fail; fi',
  'if timeout 15 wget -q -O /dev/null "http://$host/" 2>/dev/null; then echo http=ok; else echo http=fail; fi',
  'for ns in "$@"; do',
  '  if timeout 8 nslookup "$host" "$ns" 2>&1 | grep -q "^Name:"; then echo "resolver=$ns"; fi',
  'done',
].join('\n');

export interface Probe {
  dns: boolean;
  https: boolean;
  http: boolean;
  resolvers: string[]; // the ones that answered
}

// What the probe script printed; null when it printed none of its lines (the container did not run it).
export function parseProbe(out: string): Probe | null {
  const lines = out.split('\n').map((l) => l.trim());
  const flag = (name: string): boolean | undefined => {
    const line = lines.find((l) => l.startsWith(`${name}=`));
    return line === undefined ? undefined : line === `${name}=ok`;
  };
  const dns = flag('dns');
  if (dns === undefined) return null;
  return {
    dns,
    https: flag('https') ?? false,
    http: flag('http') ?? false,
    resolvers: lines.filter((l) => l.startsWith('resolver=')).map((l) => l.slice('resolver='.length)),
  };
}

// The nameservers in resolver files that a container could be asked to use: not the host's own (a loopback stub is
// reachable only from the host), no IPv6 zone, each once.
export function resolversOf(texts: (string | undefined)[]): string[] {
  const seen = new Set<string>();
  for (const text of texts) {
    for (const line of (text ?? '').split('\n')) {
      const ip = /^\s*nameserver\s+([^\s%#]+)/.exec(line)?.[1];
      if (!ip || ip === '::1' || ip === '0.0.0.0' || ip === '::' || ip.startsWith('127.') || /^fe80:/i.test(ip))
        continue;
      seen.add(ip);
    }
  }
  return [...seen];
}

// Which resolvers Docker gets, from those that answered inside a container: the host's own that do (up to three), else a
// public one. `source` says which, for the line setup prints.
export function pickDns(
  answered: readonly string[],
  hostResolvers: readonly string[],
): { dns: string[]; source: string } | null {
  const own = hostResolvers.filter((r) => answered.includes(r)).slice(0, 3);
  if (own.length) return { dns: own, source: "the host's resolvers that containers can reach" };
  const open = PUBLIC_RESOLVERS.filter((r) => answered.includes(r));
  if (open.length)
    return { dns: open, source: "public resolvers: none of the host's resolvers answers inside a container" };
  return null;
}

// The numbers of a version ('0.7.1-0.linux' → [0, 7, 1]; [] when there are none).
export const versionOf = (text: string): number[] =>
  (/(\d+(?:\.\d+)*)/.exec(text)?.[1] ?? '').split('.').filter(Boolean).map(Number);

export function atLeast(have: readonly number[], want: readonly number[]): boolean {
  for (let i = 0; i < Math.max(have.length, want.length); i++) {
    const [a, b] = [have[i] ?? 0, want[i] ?? 0];
    if (a !== b) return a > b;
  }
  return true;
}

// The oldest Sysbox a Docker version runs with ('' when any does).
export const sysboxFloor = (docker: string): string =>
  SYSBOX_FOR_DOCKER.filter(([major]) => (versionOf(docker)[0] ?? 0) >= major).map(([, sysbox]) => sysbox)[0] ?? '';

// The installed Sysbox against the pinned one and what the running Docker needs. An older one is fixed by the install
// step (it upgrades); one Docker cannot run with is an error, any other old one a warning.
export function sysboxFinding(have: string, docker: string): Finding {
  const floor = sysboxFloor(docker);
  const stale = !atLeast(versionOf(have), versionOf(SYSBOX_VERSION));
  const refused = floor !== '' && !atLeast(versionOf(have), versionOf(floor));
  return finding(
    'sysbox-version',
    !stale,
    stale
      ? `Sysbox ${have} is older than ${SYSBOX_VERSION}${refused ? `, and Docker ${docker} needs Sysbox ${floor}+ (it asks for a time namespace)` : ''}`
      : `Sysbox ${have}${docker ? ` runs with Docker ${docker}` : ''}`,
    `agentctl install --only sysbox upgrades it to ${SYSBOX_VERSION}`,
    refused ? 'error' : 'warning',
    'install',
  );
}

// What daemon.json's state says: whether agentctl can merge into it, and what in it Sysbox cannot run with.
export function daemonFindings(
  settings: Record<string, unknown> | null,
  present: boolean,
  isolation: string,
): Finding[] {
  if (settings === null) {
    return [
      finding(
        'daemon-json',
        false,
        `${DAEMON_JSON} is not a JSON object, so agentctl cannot merge its settings into it (Docker will not start with it either)`,
        `fix the JSON in ${DAEMON_JSON}, or move it aside; agentctl keeps every other key it finds`,
      ),
    ];
  }
  const out = [
    finding(
      'daemon-json',
      true,
      present
        ? `${DAEMON_JSON} is valid; agentctl merges into it and keeps its other keys (${Object.keys(settings).join(', ') || 'none'})`
        : `no ${DAEMON_JSON} yet; agentctl creates it when it needs a setting and merges into it afterwards`,
    ),
  ];
  if (isolation === 'sysbox' && 'userns-remap' in settings) {
    out.push(
      finding(
        'daemon-userns',
        false,
        `${DAEMON_JSON} sets userns-remap, which Sysbox cannot run with (it does its own user-namespace mapping)`,
        `remove "userns-remap" from ${DAEMON_JSON} and restart Docker`,
      ),
    );
  }
  return out;
}

// What the unauthenticated GET of the NetBird management API's peers says of the URL: the right API asks for a token (401
// or 403), a wrong host or path is a 404 or no answer.
export function netbirdFinding(url: string, got: HttpResult): Finding {
  const where = `${url}/api/peers`;
  if ('error' in got) {
    return finding(
      'auth-netbird',
      false,
      `the NetBird management API at ${url} does not answer: ${got.error}`,
      'check [auth.netbird] management_url (the management server’s address, with or without a trailing /api)',
    );
  }
  const asks = got.status === 401 || got.status === 403 || got.status === 200;
  return finding(
    'auth-netbird',
    asks,
    asks
      ? `the NetBird management API answers at ${where}`
      : `${where} answered ${got.status}: that is not NetBird's management API`,
    'check [auth.netbird] management_url (the management server’s address, with or without a trailing /api)',
  );
}

// The two lines of a Needs: what stopped setup, one problem per line with its fix.
export function report(found: readonly Finding[]): string {
  const lines = found.map((f) => `  - ${f.message} (fix: ${f.fix})`);
  return `${found.length === 1 ? 'one problem' : `${found.length} problems`} no setup step can fix; fix ${found.length === 1 ? 'it' : 'them all'}, then run agentctl setup again:\n${lines.join('\n')}`;
}
