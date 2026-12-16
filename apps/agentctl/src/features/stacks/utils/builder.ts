// agentlab's Docker in the agents' pool. Its BuildKit (@agentlab/platform/storage/docker BUILDER): a docker-container
// builder whose state, the build cache, is the build-cache folder in the pool, so the pool's cap holds it and its own
// GC keeps it to its share; agentctl's builds and the host agent's go through it. And the checks' cache volumes
// (scripts/check.sh, apps/web/test.sh), bound to folders in the pool's volumes folder. Where the pool can't hold them,
// Docker's own builder and store. Making them is builder.service.ts.
import { poolFolders } from '@agentlab/core/storage';
import type { Cluster } from '@/core/config.ts';

export function inPool(cfg: Cluster, name: 'build-cache' | 'volumes'): string {
  return poolFolders(cfg.data, '').find(([n]) => n === name)?.[2] ?? '';
}

// Its state: the build-cache folder in the pool.
export function state(cfg: Cluster): string {
  return inPool(cfg, 'build-cache');
}

// BUILDX_CONFIG: buildx's record of its builders, shared by agentctl's runs and the host agent's (whose HOME differs).
export function configDir(cfg: Cluster): string {
  return `${cfg.data}/state/buildx`;
}

export function on(cfg: Cluster): boolean {
  return cfg.storage.mode === 'shared' && Boolean(cfg.storage.pool_size);
}

// BuildKit's own GC keeps the cache to its share of the pool between agentctl's prunes.
export function buildkitd(cap: number): string {
  return (
    "# agentlab's BuildKit, written by agentctl apply: its cache kept to its share of the agents' pool.\n" +
    '[worker.oci]\n' +
    '  gc = true\n' +
    `  maxUsedSpace = "${Math.floor(cap / 1e6)}MB"\n`
  );
}
