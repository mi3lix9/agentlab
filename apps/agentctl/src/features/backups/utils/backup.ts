// What a nightly backup holds and how its sets are kept: names, paths and the decisions about retention. The copying is
// the services'.
import { sizeBytes } from '@agentlab/platform/cluster';
import { caps, gb } from '@agentlab/core/storage';
import { dirname } from 'node:path';
import * as config from '@/core/config.ts';
import type { Cluster } from '@/core/config.ts';

export const DB_SUFFIXES = ['.sqlite', '.sqlite3', '.db'];
export const BUSY_S = 30; // how long a locked database may hold up its copy before it's reported as failed
export const HANG_S = 30; // on top of busyS: a copy still running then is stuck (a FIFO swapped in) and is killed
export const AGENT_QUEUE_DIR = '.local/state/agent/queue'; // in the agent's home: its queue's files
export const T3_DIR = 'home/.t3'; // in the agent's folder
export const PRIVATE_FOLDERS = ['secrets', 'state', 'bark']; // under the data folder; copied into every set, owner only
export const SET = /^\d{4}-\d{2}-\d{2}$/; // one night's backup set

// What `backup run` reports.
export interface Done {
  date: string;
  databases: number;
  queues: number;
  pruned: string[];
}

// One day's backup, as `backup list` reports it.
export interface Backup {
  date: string;
  bytes: number;
  agents: string[];
}

export interface Capped {
  gone: [string, number][]; // [date, bytes] removed, oldest first
  newest: number; // bytes of the newest set, which always stays
  cap: number;
}

export function root(cfg: Cluster): string {
  return `${cfg.data}/backups`;
}

export function t3Root(cfg: Cluster, agentId: string): string {
  return `${config.agent(cfg, agentId).path}/${T3_DIR}`;
}

export function parent(rel: string): string {
  const up = dirname(rel);
  return up === '.' ? '' : up;
}

export function day(at: Date = new Date()): string {
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
}

export function backupsCap(cfg: Cluster): number {
  return caps(sizeBytes(cfg.storage.budget)).backups;
}

// The warning when the newest set alone is past the cap, or ''.
export function newestTooBig(c: Pick<Capped, 'newest' | 'cap'>): string {
  if (c.newest <= c.cap) return '';
  return `the newest backup alone takes ${gb(c.newest)}, past the backups cap of ${gb(c.cap)}: raise [storage] budget`;
}

// The sets (names of folders in the backups folder, oldest first) older than [backups] keep_days.
export function expired(names: string[], keepDays: number, today: Date): string[] {
  const oldest = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (keepDays - 1));
  const gone: string[] = [];
  for (const name of names) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(name);
    if (!m) continue;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (Number.isNaN(d.getTime()) || d >= oldest) continue;
    gone.push(name);
  }
  return gone;
}

// The sets ([date, bytes], oldest first) that go to bring the whole folder (`total` bytes, anything else in it counts)
// under `cap`: the oldest first, and the newest always stays.
export function overCap(sets: [string, number][], total: number, cap: number): Capped {
  const left = [...sets];
  const gone: [string, number][] = [];
  let size = total;
  while (size > cap && left.length > 1) {
    const [date, bytes] = left.shift() as [string, number];
    gone.push([date, bytes]);
    size -= bytes;
  }
  return { gone, newest: left.at(-1)?.[1] ?? 0, cap };
}

// The line `agentctl backup list` prints for one day.
export function listLine(row: Backup): string {
  return `  ${row.date}  ${(row.bytes / 2 ** 20).toFixed(1).padStart(8)} MiB  ${row.agents.join(', ')}`;
}

// A database or queue that could not be copied: its name (below its data folder) and why.
export interface Lost {
  name: string;
  why: string;
}

const LOST_SHOWN = 3;

// The failure's text: a first line that says what failed on its own (the hub shows only that line), then each reason.
export function lostText(lost: Lost[], total: number): string {
  const shown = lost.slice(0, LOST_SHOWN).map((l) => l.name);
  const more = lost.length - shown.length;
  const first = `${lost.length} of ${total} could not be backed up: ${shown.join(', ')}${more > 0 ? ` (and ${more} more)` : ''}`;
  return [first, ...lost.map((l) => `  ${l.name}: ${l.why}`)].join('\n');
}
