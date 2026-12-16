// What the storage tests share: a per-person config, a conversion's state file, a sparse image, and the services over a
// fake host (the real ones, with the commands and the stacks answered by the test).
import { mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import type { Cluster } from '#agentctl/src/core/config.ts';
import { Plan, type UtilApi } from '#agentctl/src/core/util.ts';
import { StorageDisksService, type StorageDisks } from '#agentctl/src/features/storage/index.ts';
import type { Deploy } from '#agentctl/src/features/storage/utils/deploy.ts';
import { resolve } from '#tests/agentctl/support/helpers.ts';

export const GIB = 2 ** 30;
export const MIB = 2 ** 20;

export function perPerson(storage: Record<string, unknown> = {}, data?: string): Cluster {
  const sections: Record<string, unknown> = { storage__mode: 'per-person' };
  for (const [k, v] of Object.entries(storage)) sections[`storage__${k}`] = v;
  const cfg = resolve(undefined, sections);
  if (data !== undefined) cfg.data = data;
  return cfg;
}

export function saveProgress(cfg: Cluster, disk: string, p: Record<string, unknown>): void {
  mkdirSync(`${cfg.data}/state`, { recursive: true });
  writeFileSync(`${cfg.data}/state/convert-${disk}.json`, JSON.stringify(p));
}

export function blank(path: string, size: number): void {
  writeFileSync(path, '');
  truncateSync(path, size);
}

// A dry plan: it only records what it would change (OUT.changes).
export const dryPlan = (util: UtilApi): Plan => new Plan(true, util);

// The stacks' deploy service as far as the storage services use it: what a test names, the rest never called.
export const deployWith = (parts: Partial<Deploy> = {}): Deploy => ({ ...({} as Deploy), ...parts });

// The disks service over `util`, `deploy` and a proc folder of the test's own, with parts replaced.
export const disksWith = (
  util: UtilApi,
  deploy: Deploy = deployWith(),
  proc = '/nonexistent',
  parts: Partial<StorageDisks> = {},
): StorageDisks => ({ ...StorageDisksService.make(util, deploy, proc), ...parts });
