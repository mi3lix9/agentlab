// Coolify's API for deploy = "coolify": one service per stack, one environment per agent plus one for the core. The
// calls are coolify.service.ts; this is what they are made of.
import { join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { isObject } from '@/core/util.ts';

export type StackKind = 'core' | 'bark' | 'docket' | 'agent' | 'channels' | 'companion';
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

// The objects of a list Coolify answered with ([] for anything else).
export function list(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter(isObject) : [];
}

export function environmentOf(kind: StackKind, key: string | null, cfg: Cluster): string {
  if (kind === 'core' || kind === 'bark' || kind === 'docket' || kind === 'channels') return 'core';
  if (kind === 'agent' && key !== null) return key;
  return cfg.companions.find((c) => c.name === key)?.agent ?? 'core';
}

export function uuidFile(folder: string): string {
  return join(folder, '.coolify-service-uuid');
}

// The states after which Coolify is done with a deployment.
export const DONE = new Set(['finished', 'failed', 'cancelled', 'cancelled-by-user']);

export function logTail(logs: unknown, lines = 6): string {
  let entries: unknown = logs ?? [];
  if (typeof logs === 'string') {
    try {
      entries = JSON.parse(logs) as unknown;
    } catch {
      return logs.slice(-600);
    }
  }
  const text = (Array.isArray(entries) ? entries : [])
    .filter(isObject)
    .filter((e) => e['output'])
    .map((e) => String(e['output']).trim())
    .join('\n');
  return text.split('\n').slice(-lines).join('\n') || 'no log';
}
