// agentlab's Docker never grows past its caps: after every build and deploy (and on `agentctl storage clean`) its
// images nothing uses go (outside the pool only the current and previous stay) with its unused volumes, and the build
// cache is pruned to its share of the pool; before a build or an update the budget (the pool and the WSL disk) is
// measured after that clean and the work refused when it would not fit. What goes is decided in
// @agentlab/platform/storage/docker, which the host's janitor runs too; storagegc.service.ts runs it.
import { caps, STALE_S, type Budget } from '@agentlab/core/storage';
import type { Removal } from '@agentlab/platform/storage/docker';
import type { Cluster } from '@/core/config.ts';
import { sizeBytes } from '@/core/util.ts';

export interface Cleaned {
  images: Removal[];
  volumes: Removal[];
  build_cache: number; // bytes the prune freed
  freed: number; // bytes in all, about (on a dry run: what it would free)
}

export function cacheCap(cfg: Cluster): number {
  return caps(sizeBytes(cfg.storage.budget || '100G'))['build-cache'];
}

// The budget as the host's watcher measured it, while fresh enough to decide a build on (STALE_S); null otherwise.
export function freshBudget(got: Budget | null, at: number): Budget | null {
  return got && at - got.at <= STALE_S ? got : null;
}
