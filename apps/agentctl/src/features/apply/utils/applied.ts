// What `agentctl apply` reports and the names its steps share.
import { createPublicKey } from 'node:crypto';
import { privateHttps, type AgentCfg, type Cluster } from '@/core/config.ts';
import type { Failed, TimeoutExpired } from '@/core/errors.ts';
import { isObject } from '@/core/util.ts';
import type { Result } from '@/features/companions/index.ts';
import { render } from '@/features/stacks/index.ts';
import type { convert } from '@/features/storage/index.ts';

export const FIREWALL_UNIT = 'agentlab-firewall.service';
export const HOST_SERVICES = ['agentlab-watch.service', 'agentlab-throttle.service'];
export const BRIDGED_SEED = 'bridged-threads.json'; // in the agent's ~/.agentlab
export const ACCOUNTS_STATE = '.local/state/agent/accounts';
export const SIGN_INS: [string, string][] = [
  ['.claude', '.credentials.json'],
  ['.codex', 'auth.json'],
];

// A phase of `apply` that took this long or more is named at its end (in the update's log, and on its step line).
export const SLOW_S = 1;

export type ApplyFailure = Failed | TimeoutExpired;

// What `agentctl apply` reports.
export interface Applied {
  changed_files: string[];
  companion_templates: Record<string, Result>;
  conversions: convert.Launch[]; // the btrfs conversions launched, each with whether it came up
  slow?: string[]; // the phases that took a second or more, "wsl host 4.2s"
}

// One line of an agent's ~/.agentlab/companions.json.
export interface CompanionEntry {
  name: string;
  display_name: string;
}

export function companionList(cfg: Cluster, a: AgentCfg): CompanionEntry[] {
  return cfg.companions.filter((c) => c.agent === a.id).map((c) => ({ name: c.name, display_name: c.display_name }));
}

// The phases that were slow, slowest first: "wsl host 4.2s".
export function slowest(slow: readonly [string, number][]): string[] {
  return slow.toSorted((a, b) => b[1] - a[1]).map(([phase, took]) => `${phase} ${took.toFixed(1)}s`);
}

// The seed of the chats each companion started through the bridge, as the file the agent's Accounts app reads.
export function bridgedSeedText(seed: Record<string, string[]>): string {
  return `${JSON.stringify(seed)}\n`;
}

// The agent's ~/.agentlab/companions.json as it should read.
export function companionListText(cfg: Cluster, a: AgentCfg): string {
  return `${JSON.stringify(companionList(cfg, a), null, 1)}\n`;
}

// 'ok' when ~/rel is a real folder all the way down, 'missing' when a part is absent, else why it was refused.
export function mountState(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return 'missing';
  return code === 'ELOOP' || code === 'ENOTDIR' ? 'a link or a file is in its path' : String(error);
}

// Whether the text of ~/.claude.json holds a login (counts only with oauthAccount).
export function claudeJsonSignedIn(text: string | null): boolean {
  try {
    const parsed: unknown = text ? JSON.parse(text) : null;
    return isObject(parsed) && Boolean(parsed['oauthAccount']);
  } catch {
    return false;
  }
}

// Whether the Accounts app's .migrations.json records one-time step `step`.
export function stepRecorded(did: unknown, step: string): boolean {
  return isObject(did) && typeof did[step] === 'string';
}

// The public key (SPKI PEM) of a private key (PKCS#8 PEM), '' while there is none.
export function publicKeyOf(pem: string): string {
  return pem ? createPublicKey(pem).export({ type: 'spki', format: 'pem' }).toString() : '';
}

// The ids of the `.key` files in `names` that no id in `kept` owns.
export function staleKeyIds(names: readonly string[], kept: ReadonlySet<string>): string[] {
  return names.filter((n) => n.endsWith('.key') && !kept.has(n.slice(0, -4))).map((n) => n.slice(0, -4));
}

// The folders apply makes under the data folder: root's alone (mode 0700) and the shared ones (0755).
export function dataFolders(cfg: Cluster): { priv: string[]; shared: string[] } {
  const data = cfg.data;
  // hub/data holds phone-push keys: root only.
  const priv = [
    `${data}/secrets`,
    `${data}/secrets/agents`,
    `${data}/secrets/companions`,
    `${data}/backups`,
    `${data}/hub/data`,
    // the admin audit log: each service's own folder (the gate's is given to its uid after)
    `${data}/${render.AUDIT_DIR}`,
    `${data}/${render.AUDIT_DIR}/hub`,
    `${data}/${render.AUDIT_DIR}/gate`,
  ];
  if (cfg.access_log) priv.push(`${data}/logs`, `${data}/${render.EDGE_LOG_DIR}`);
  const shared = [
    `${data}/disks`,
    `${data}/shared`,
    `${data}/rendered`,
    `${data}/hub`,
    `${data}/hub/watch`,
    `${data}/hub/watch/requests`,
    `${data}/companions`,
    `${data}/queues`,
    `${data}/files`,
  ];
  if (cfg.storage.mode === 'per-person') shared.push(`${data}/people`);
  else if (!cfg.storage.pool_size) shared.push(`${data}/agents`);
  if (cfg.auth.ingress === 'public' || privateHttps(cfg)) priv.push(`${data}/edge-acme`);
  return { priv, shared };
}
