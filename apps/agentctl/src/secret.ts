// `agentctl secret set <name>`: value from stdin only, never argv, written to the file agentlab reads.
import { companionKeys, type ChatApp } from '@agentlab/cluster';
import { mkdirSync, readSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Cluster } from './config.ts';
import { AGENT_UID, chown, Failed, isDir, needRoot, OUT, say, writeAtomic } from './util.ts';

export interface SecretRow {
  name: string;
  about: string;
  set: boolean;
}

const COMPANION = /^companion\/([^/]+)\/([^/]+)$/; // a hint's parts: whether the companion and the file exist

// {name: [what it is, file]} for the secrets this cluster uses.
export function known(cfg: Cluster): Map<string, [string, string]> {
  const data = cfg.data;
  const out = new Map<string, [string, string]>([
    ['cloudflare-api', ['the Cloudflare API token', cfg.cloudflare.api_token_file]],
    ['coolify', ['the Coolify API token', cfg.coolify.token_file]],
    [
      'auto-reply',
      ['the auto-reply API key of the [auto_reply] provider (not needed for ollaya)', cfg.auto_reply.key_file],
    ],
    [
      'tailscale-authkey',
      ['a Tailscale auth key (signs this machine in without opening a browser)', `${data}/secrets/tailscale-authkey`],
    ],
    ['tinyauth-google-id', ["the Google OAuth client's id (tinyauth)", cfg.tinyauth.google_client_id_file]],
    ['tinyauth-google-secret', ["the Google OAuth client's secret (tinyauth)", cfg.tinyauth.google_client_secret_file]],
  ]);
  for (const c of cfg.companions) {
    for (const key of companionKeys(c.apps)) {
      out.set(`companion/${c.name}/${key}`, [
        `${c.display_name}'s ${key}`,
        `${data}/secrets/companions/${c.name}/${key}`,
      ]);
    }
  }
  return out;
}

export function listing(cfg: Cluster): SecretRow[] {
  return [...known(cfg)].map(([name, [about, path]]) => {
    let set = false;
    try {
      const st = statSync(path);
      set = st.isFile() && st.size > 0;
    } catch {
      set = false;
    }
    return { name, about, set };
  });
}

// What reads a secret: a hidden prompt at a terminal, else stdin; tests replace these.
export const input = {
  isatty: (): boolean => process.stdin.isTTY,
  stdin: (): string => {
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(65536);
    for (;;) {
      let n: number;
      try {
        n = readSync(0, buf, 0, buf.length, null);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EAGAIN') continue;
        if ((error as NodeJS.ErrnoException).code === 'EOF') break;
        throw error;
      }
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks).toString('utf8');
  },
  prompt: (question: string): string => hidden(question),
};

// A line typed without echo (stty off while it is read).
function hidden(question: string): string {
  process.stderr.write(question);
  Bun.spawnSync(['stty', '-echo'], { stdin: 'inherit' });
  try {
    const line: string[] = [];
    const one = Buffer.alloc(1);
    while (readSync(0, one, 0, 1, null) === 1 && one[0] !== 10) line.push(one.toString('utf8'));
    return line.join('');
  } finally {
    Bun.spawnSync(['stty', 'echo'], { stdin: 'inherit' });
    process.stderr.write('\n');
  }
}

export function readValue(about: string): string {
  const atTerminal = input.isatty() && !OUT.json;
  const value = (atTerminal ? input.prompt(`Paste ${about} (hidden), then Enter: `) : input.stdin()).trim();
  if (!value) throw new Failed('no value given: pipe it in, e.g. `agentctl secret set cloudflare-api < token.txt`');
  return value;
}

export function setSecret(cfg: Cluster, name: string): { name: string; path: string } {
  needRoot('agentctl secret set');
  const secrets = known(cfg);
  const found = secrets.get(name);
  if (!found) {
    const m = COMPANION.exec(name);
    const comp = m ? cfg.companions.find((c) => c.name === m[1]) : undefined;
    const apps: ChatApp[] = comp ? comp.apps : ['slack'];
    let hint: string;
    if (m && !comp) hint = `no companion '${m[1] ?? ''}'`;
    else if (m)
      hint = `${m[2] ?? ''} is not a secret of this ${apps.join('+')} companion (${companionKeys(apps).join(', ')})`;
    else
      hint = `known: ${[...secrets.keys()].filter((n) => !n.startsWith('companion/')).join(', ')}, companion/<name>/<file>`;
    throw new Failed(`unknown secret '${name}': ${hint}`);
  }
  const [about, path] = found;
  const value = readValue(about);
  const owner = name.startsWith('companion/') ? AGENT_UID : 0;
  const folder = dirname(path);
  if (!isDir(folder)) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    chown(folder, owner);
  }
  writeAtomic(path, `${value}\n`, 0o600, { uid: owner, gid: owner });
  say(`saved ${about} to ${path}`);
  return { name, path };
}
