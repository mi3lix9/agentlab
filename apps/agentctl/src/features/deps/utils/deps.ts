// What the host's dependency upgrades (the deps-upgrade job, apps/backend/src/features/deps) left in <data>/state/deps, for status and
// doctor: how to name and print it.
import { join } from 'node:path';
import { shortName, shortVersion } from '@agentlab/platform/utils/text';
import type { Cluster } from '@/core/config.ts';

export const HELD_WARN_DAYS = 14; // held back this long: doctor warns, someone should look at the failing check

export interface Held {
  name: string; // kind:name, e.g. npm:zod, bun:bun, image:filebrowser, build:node
  version: string;
  check: string;
  at: number; // ms
}

export interface Dependencies {
  checked_at: number | null; // ms of the last run; null before the first
  upgraded: number;
  held: Held[];
}

export function dir(cfg: Cluster): string {
  return join(cfg.data, 'state', 'deps');
}

function day(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// "up to date (tested on this machine)", "3 upgraded on 2026-12-01 (tested on this machine)", "held: zod@4.7.0
// (test)", or both; "not checked yet" before a run.
export function line(d: Dependencies): string {
  if (d.checked_at === null && !d.held.length) return 'not checked yet';
  const tested = d.checked_at === null ? '' : ' (tested on this machine)';
  const parts: string[] = [];
  if (d.upgraded && d.checked_at !== null) parts.push(`${d.upgraded} upgraded on ${day(d.checked_at)}${tested}`);
  if (d.held.length) {
    parts.push(`held: ${d.held.map((h) => `${shortName(h.name)}@${shortVersion(h.version)} (${h.check})`).join(', ')}`);
  }
  return parts.join('; ') || `up to date${tested}`;
}
