// agentlab expose | unexpose | exposed: this agent's public URLs ([public] in the cluster's config). The agent has no
// network path to the host, so each change is a request file the host's watcher checks and acts on
// (@agentlab/requests/expose); the host answers in ~/.agentlab/results/<id>.json within a second or two.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { EXPOSED_FILE } from '@agentlab/cluster';
import { newRequestId, RESULTS_DIR } from '@agentlab/requests';
import { ExposeResult, writeExposeRequest, type ExposeRequest } from '@agentlab/requests/expose';

export const USAGE = `agentlab: this agent's public URLs (when the cluster has them on).
  agentlab expose <port> [name] [--path /prefix]
                          publish a port of this agent on https://<name>…, printed when it is live. The service must
                          listen on 0.0.0.0 (not 127.0.0.1). name defaults to the port; T3's port (3773) is public
                          only under /api/hooks/ (its webhooks). --path limits the route to one path prefix.
  agentlab unexpose <name>  take it off the internet
  agentlab exposed          this agent's public URLs
Anyone on the internet can reach an exposed route: no sign-in is in front of it.
`;

export interface Deps {
  home: string;
  say: (text: string) => void;
  waitS: number;
  sleep: (ms: number) => Promise<void>;
}

export function defaults(): Deps {
  return {
    home: process.env['HOME'] || homedir(),
    say: (t) => process.stdout.write(`${t}\n`),
    waitS: 20,
    sleep: (ms) => Bun.sleep(ms),
  };
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

// The request written, then the host's answer (or a timeout: the watcher is down or [public] is off).
export async function ask(d: Deps, request: ExposeRequest): Promise<ExposeResult> {
  writeExposeRequest(d.home, request);
  const path = join(d.home, RESULTS_DIR, `${request.id}.json`);
  for (let waited = 0; waited < d.waitS * 1000; waited += 250) {
    const got = ExposeResult.safeParse(readJson(path));
    if (got.success) return got.data;
    await d.sleep(250);
  }
  throw new Error(`no answer from the host in ${d.waitS} s (is its watcher running?); the request stays queued`);
}

function exposed(d: Deps): number {
  const list = readJson(join(d.home, EXPOSED_FILE)) as
    { enabled?: boolean; routes?: { name: string; port: number; url: string }[] } | undefined;
  if (list?.enabled === false) d.say('public URLs are off on this cluster');
  const routes = list?.routes ?? [];
  if (!routes.length) {
    d.say('nothing is public');
    return 0;
  }
  for (const r of routes) d.say(`${r.name}\tport ${r.port}\t${r.url}`);
  return 0;
}

export async function run(d: Deps, argv: string[]): Promise<number> {
  const args = [...argv];
  let path: string | undefined;
  const at = args.indexOf('--path');
  if (at >= 0) {
    path = args[at + 1];
    if (!path) {
      d.say('--path needs a value, e.g. --path /webhook');
      return 2;
    }
    args.splice(at, 2);
  }
  const [command, ...rest] = args;
  if (command === 'exposed' && !rest.length) return exposed(d);
  let request: ExposeRequest;
  if (command === 'expose' && rest.length >= 1 && rest.length <= 2) {
    const port = Number(rest[0]);
    if (!Number.isInteger(port)) {
      d.say(`not a port: ${rest[0] ?? ''}`);
      return 2;
    }
    const name = rest[1] ?? String(port);
    request = { id: newRequestId(), action: 'expose', name, port, at: Date.now(), ...(path ? { path } : {}) };
  } else if (command === 'unexpose' && rest.length === 1 && rest[0]) {
    request = { id: newRequestId(), action: 'unexpose', name: rest[0], at: Date.now() };
  } else {
    d.say(USAGE.trimEnd());
    return command === 'help' || command === '--help' || command === '-h' ? 0 : 2;
  }
  let result: ExposeResult;
  try {
    result = await ask(d, request);
  } catch (error) {
    d.say((error as Error).message);
    return 1;
  }
  d.say(result.url && result.ok ? result.url : result.message);
  if (result.ok && result.url) d.say(result.message);
  return result.ok ? 0 : 1;
}
