// Keeps T3, Claude Code, Codex and the other CLIs current: every AGENTLAB_UPDATE_HOURS each moves to its newest
// release past the grace period; T3 (and the account pool) restart onto a newer installed version only while no chat
// is running. The settings, the files it keeps, and the decisions that read no file.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HOUR_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { z } from 'zod';

const HOME = homedir();
export const STAMP = join(HOME, '.config', 'agent', 'tools-updated');
export const WAITING = join(HOME, '.config', 'agent', 't3-update.json'); // read by the hub (through the summary)
export const WAITER = join(HOME, '.local', 'state', 'agent', 'tools', 'waiter.json');
export const POOL_VERSION = '/tmp/pool-version'; // written by the pool program as it starts

export interface Settings {
  hours: number; // between tools updates; 0 turns them off
  waitHours: number; // how long a new T3 waits behind a busy one before the cycle gives up on it
  onBusy: 'defer' | 'resume'; // then: wait for the next cycle, or restart anyway (T3 resumes cut-off turns)
}

export function settingsFrom(env: Record<string, string | undefined> = process.env): Settings {
  return {
    hours: Number(env['AGENTLAB_UPDATE_HOURS'] || 6),
    waitHours: Number(env['AGENTLAB_UPDATE_WAIT_HOURS'] || 4),
    onBusy: env['AGENTLAB_ON_BUSY'] === 'resume' ? 'resume' : 'defer',
  };
}

// Where a new version stands: a restart only from busy to idle; deferred to the next cycle after waitHours busy.
export type Aligned = 'current' | 'restarted' | 'busy' | 'unknown';
export type Step = Aligned | 'resumed' | 'deferred';

// Whether the tools are due, from when the stamp was last touched (epoch ms; undefined: never).
export function dueAt(settings: Settings, now: number, stampedAt: number | undefined): boolean {
  if (settings.hours <= 0) return false;
  return stampedAt === undefined || now - stampedAt >= settings.hours * HOUR_MS;
}

// The running T3 server's version, from its binary's path; '' when not running.
export function runningT3(ps: string): string {
  const found = [...new Set([...ps.matchAll(/\/\.t3\/runtime\/versions\/(\d[\w.-]*)\//g)].map((m) => m[1] ?? ''))];
  return found.toSorted().at(-1) ?? '';
}

// The agent's accounts service reads this file for the hub, so `since` stays epoch seconds.
export const Waiting = z.object({ installed: z.string(), running: z.string(), since: z.number() });

// In memory both are epoch ms. A file without `v` is from before the ms release and holds seconds.
export const WaiterState = z.object({ since: z.number().nullable(), until: z.number() });
export type WaiterState = z.infer<typeof WaiterState>;

export const WaiterFile = WaiterState.extend({ v: z.literal(2).optional() });

export function waiterFromFile(file: z.infer<typeof WaiterFile>): WaiterState {
  if (file.v === 2) return { since: file.since, until: file.until };
  return {
    since: file.since === null ? null : file.since * SECOND_MS,
    until: file.until * SECOND_MS,
  };
}

export const waiterToFile = (state: WaiterState): z.infer<typeof WaiterFile> => ({ v: 2, ...state });
