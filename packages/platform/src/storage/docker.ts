// agentlab's share of Docker, read from `docker system df -v --format json`: its images (agentlab/<name>, and the
// checks' agentlab-<name>), the build cache (only agentlab builds on its hosts) and its volumes.
import { z } from 'zod';

// Every image, container and volume agentlab's checks and tests make carries this label.
export const CHECK_LABEL = 'agentlab.check';
// A volume bound to a folder in the agents' pool carries this: du counts it there, and removing it would leave its files.
export const POOL_LABEL = 'agentlab.pool';

// agentlab's own BuildKit, a docker-container builder whose state volume is bound to the build-cache folder in the
// agents' pool, so the build cache counts in the pool's cap; without a pool, builds use Docker's own builder.
export const BUILDER = 'agentlab';
export const BUILDER_VOLUME = `buildx_buildkit_${BUILDER}0_state`;

const Image = z.object({
  ID: z.string(),
  Repository: z.string(),
  Tag: z.string(),
  Size: z.string(),
  SharedSize: z.string(),
  UniqueSize: z.string(),
  Containers: z.string(),
});
const Volume = z.object({ Name: z.string(), Labels: z.string(), Size: z.string(), Links: z.string() });
const Cache = z.object({ Size: z.string(), InUse: z.string() });
export const SystemDf = z.object({
  Images: z.array(Image).nullable().default([]),
  Volumes: z.array(Volume).nullable().default([]),
  BuildCache: z.array(Cache).nullable().default([]),
});
export type SystemDf = z.infer<typeof SystemDf>;
export type DfImage = z.infer<typeof Image>;
export type DfVolume = z.infer<typeof Volume>;

const DOCKER_SIZE = /^(\d+(?:\.\d+)?)\s*([kKMGTP]?)i?B$/;
const DOCKER_UNITS: Record<string, number> = { '': 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15 };

// Docker's human sizes ('571.7MB', '12.29kB', '0B'; decimal units) -> bytes; 'N/A' and anything else -> 0.
export function dockerBytes(text: string): number {
  const m = DOCKER_SIZE.exec(text.trim());
  return m ? Math.round(Number(m[1]) * (DOCKER_UNITS[m[2] ?? ''] ?? 1)) : 0;
}

export function isAgentlabImage(repository: string): boolean {
  return repository.startsWith('agentlab/') || repository.startsWith('agentlab-');
}

export function labelsOf(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of text.split(',')) {
    const eq = pair.indexOf('=');
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

export function isAgentlabVolume(v: Pick<DfVolume, 'Name' | 'Labels'>): boolean {
  return v.Name.startsWith('agentlab-') || CHECK_LABEL in labelsOf(v.Labels);
}

// Bytes of agentlab's images: what each holds alone, plus the largest layers they share (counted once).
export function imageBytes(df: SystemDf): number {
  const ours = (df.Images ?? []).filter((i) => isAgentlabImage(i.Repository));
  const unique = ours.reduce((n, i) => n + dockerBytes(i.UniqueSize), 0);
  return unique + Math.max(0, ...ours.map((i) => dockerBytes(i.SharedSize)));
}

function inPool(v: Pick<DfVolume, 'Labels'>): boolean {
  return POOL_LABEL in labelsOf(v.Labels);
}

// agentlab's volumes in Docker's own store (those bound into the pool are measured there).
export function volumeBytes(df: SystemDf): number {
  return (df.Volumes ?? [])
    .filter((v) => isAgentlabVolume(v) && !inPool(v))
    .reduce((n, v) => n + dockerBytes(v.Size), 0);
}

export function buildCacheBytes(df: SystemDf): number {
  return (df.BuildCache ?? []).reduce((n, c) => n + dockerBytes(c.Size), 0);
}

// --- What the GC removes (agentctl after every build and deploy, `agentctl storage clean`, the host's janitor) -------

// Every image agentctl builds carries this label (the hash of what it was built from), dangling ones too.
export const SOURCE_LABEL = 'agentlab.source';
// The local tags kept: agentlab/<name>:latest and :runtime (an image that holds only its runtime) are what the stacks
// run, agentlab/agent:previous what a rollback goes back to.
export const KEPT_TAGS: ReadonlySet<string> = new Set(['latest', 'runtime', 'previous']);
// The agent image and the host's Valkey are built from it: its newest version stays.
export const VALKEY_IMAGE = 'agentlab/valkey';

export interface Removal {
  name: string; // repository:tag, an untagged image's ID, or a volume's name
  bytes: number; // about what removing it frees
}

export interface GcPlan {
  images: Removal[];
  volumes: Removal[];
  cacheCap: number; // the build cache's cap in bytes
  cacheOver: number; // its bytes past the cap
}

function newestValkey(images: readonly DfImage[]): string {
  const tags = images.filter((i) => i.Repository === VALKEY_IMAGE).map((i) => i.Tag);
  return tags.toSorted((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0] ?? '';
}

// agentlab's images no container uses, but the kept tags and the newest Valkey; untagged ones only when agentlab built
// them (`built`: the IDs of those with SOURCE_LABEL or CHECK_LABEL). Never any other image on the host.
export function unusedImages(df: SystemDf, built: ReadonlySet<string> = new Set()): Removal[] {
  const all = df.Images ?? [];
  const valkey = newestValkey(all);
  const kept = (i: DfImage): boolean =>
    (i.Repository.startsWith('agentlab/') && KEPT_TAGS.has(i.Tag)) ||
    (i.Repository === VALKEY_IMAGE && i.Tag === valkey);
  const goes = (i: DfImage): boolean =>
    i.Containers === '0' && !kept(i) && (i.Repository === '<none>' ? built.has(i.ID) : isAgentlabImage(i.Repository));
  // an image's bytes count once, and not at all while another of its tags stays
  const counted = new Set(all.filter((i) => !goes(i)).map((i) => i.ID));
  return all.filter(goes).map((i) => {
    const bytes = counted.has(i.ID) ? 0 : dockerBytes(i.UniqueSize);
    counted.add(i.ID);
    return { name: i.Repository === '<none>' || i.Tag === '<none>' ? i.ID : `${i.Repository}:${i.Tag}`, bytes };
  });
}

// agentlab's volumes (named agentlab-*, or labelled CHECK_LABEL) no container uses, but those bound into the pool.
export function unusedVolumes(df: SystemDf): Removal[] {
  return (df.Volumes ?? [])
    .filter((v) => isAgentlabVolume(v) && !inPool(v) && v.Links === '0')
    .map((v) => ({ name: v.Name, bytes: dockerBytes(v.Size) }));
}

// `cache`: the build cache's bytes, Docker's own builder's unless agentlab's builder holds it in the pool.
export function gcPlan(
  df: SystemDf,
  cacheCap: number,
  built: ReadonlySet<string> = new Set(),
  cache = buildCacheBytes(df),
): GcPlan {
  return {
    images: unusedImages(df, built),
    volumes: unusedVolumes(df),
    cacheCap,
    cacheOver: Math.max(0, cache - cacheCap),
  };
}

// The untagged images agentlab built, one listing per label (Docker ANDs its filters).
export const BUILT_DANGLING: readonly string[][] = [SOURCE_LABEL, CHECK_LABEL].map((label) => [
  'docker',
  'images',
  '-q',
  '--no-trunc',
  '--filter',
  'dangling=true',
  '--filter',
  `label=${label}`,
]);

// BuildKit's cache pruned down to its cap (Docker 28 and later; --keep-storage before): `builder`'s, or Docker's own.
export function pruneCache(cap: number, old = false, builder = ''): string[] {
  const which = builder ? ['buildx', 'prune', '--builder', builder] : ['builder', 'prune'];
  return ['docker', ...which, '-f', old ? '--keep-storage' : '--max-used-space', String(cap)];
}

// What a prune printed it freed ("Total:	1.2GB"), 0 when it does not say.
export function prunedBytes(out: string): number {
  return dockerBytes(/Total(?: reclaimed space)?:\s*(\S+)/.exec(out)?.[1] ?? '');
}
