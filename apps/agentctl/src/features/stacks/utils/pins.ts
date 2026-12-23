// The third-party versions agentlab runs: versions.json at the release's root (the stacks' images, and what the agent
// image is built from), which the host's dependency upgrade moves. An update that broke something is rolled back and
// held (<data>/state/deps/rolled-back.json): while the pin still names the held version, its previous one runs. Reading
// and writing those files is pins.service.ts; what follows is the rules over what it read.
import { Holds, parseImage, tail, type Hold } from '@agentlab/platform/releases';
import { join } from 'node:path';
import { z } from 'zod';
import type { Cluster } from '@/core/config.ts';

export const IMAGES = ['bark', 'cloudflared', 'filebrowser', 'gowa', 'tinyauth', 'traefik', 'valkey'] as const;
export type PinnedImage = (typeof IMAGES)[number];
export const BUILDS = ['codebase-memory-mcp', 'git', 'node', 'pctx', 'rtk-oss', 'ttyd'] as const;
export type BuildPin = (typeof BUILDS)[number];

const Versions = z.object({
  images: z.object(Object.fromEntries(IMAGES.map((n) => [n, z.string().min(1)])) as Record<PinnedImage, z.ZodString>),
  builds: z.object(Object.fromEntries(BUILDS.map((n) => [n, z.string().min(1)])) as Record<BuildPin, z.ZodString>),
});
export type Versions = z.infer<typeof Versions>;

// versions.json's text (undefined: not there) as the pins; a missing or malformed file throws.
export function parseVersions(root: string, text: string | undefined): Versions {
  if (text === undefined) throw new Error(`${root}/versions.json is missing`);
  return Versions.parse(JSON.parse(text));
}

export function rolledBackPath(cfg: Cluster): string {
  return join(cfg.data, 'state', 'deps', 'rolled-back.json');
}

// The holds in rolled-back.json's content ({} when it is none or malformed).
export function parseHolds(loaded: unknown): Record<string, Hold> {
  const parsed = Holds.safeParse(loaded ?? {});
  return parsed.success ? parsed.data : {};
}

// The holds with `version` of `key` (image:<name> or build:<name>) held back: `previous` runs while the pin still names
// it.
export function withHold(
  all: Record<string, Hold>,
  key: string,
  version: string,
  previous: string,
  check: string,
  log: string,
  at: number,
): Record<string, Hold> {
  return { ...all, [key]: { version, previous, check, log: tail(log), at } };
}

// A step of the Dockerfile failing is the versions' doing (a missing package, a new version that breaks its install, a
// base image that is not there)...
const BUILD_STEP_FAILED =
  /did not complete successfully|returned a non-zero code|failed to resolve source metadata|does not run codebase-memory-mcp/;
// ...unless the build was cancelled on its way (the export at its end, a builder that went away): the machine's doing.
const BUILD_CANCELLED = /\bCANCELED\b|\bCanceled:|context canceled/;

// Whether a failed build's message blames the build pins it was built with.
export function buildBlamesPins(message: string): boolean {
  return BUILD_STEP_FAILED.test(message) && !BUILD_CANCELLED.test(message);
}

// The holds a newer pin has not replaced (a newer version came out and is tried instead), less the build holds made by a
// build that only died on its way.
export function keptHolds(all: Record<string, Hold>, v: Versions): Record<string, Hold> {
  const pinned = (key: string): string | undefined => {
    const [kind, name] = key.split(':') as [string, string];
    return kind === 'image' ? v.images[name as PinnedImage] : v.builds[name as BuildPin];
  };
  const wrong = (key: string, h: { check: string; log: string }): boolean =>
    key.startsWith('build:') && h.check === 'build' && !buildBlamesPins(h.log);
  return Object.fromEntries(Object.entries(all).filter(([k, h]) => pinned(k) === h.version && !wrong(k, h)));
}

export function effective(held: Record<string, Hold>, key: string, pinned: string): string {
  const hold = held[key];
  return hold?.previous && hold.version === pinned ? hold.previous : pinned;
}

// Each pinned image as a stack runs it.
export function imagesOf(held: Record<string, Hold>, v: Versions): Record<PinnedImage, string> {
  return Object.fromEntries(IMAGES.map((n) => [n, effective(held, `image:${n}`, v.images[n])])) as Record<
    PinnedImage,
    string
  >;
}

// What the agent image is built from.
export function buildsOf(held: Record<string, Hold>, v: Versions): Record<BuildPin, string> {
  return Object.fromEntries(BUILDS.map((n) => [n, effective(held, `build:${n}`, v.builds[n])])) as Record<
    BuildPin,
    string
  >;
}

// The agent image's build arguments for those (git, ttyd, pctx, codebase-memory-mcp and rtk-oss are pinned with their
// archive's checksum: <version>@sha256:<hex>; an install's own git or ttyd pin from before has none until the dependency
// upgrade adds it, and its checksum argument is empty).
export function buildArgs(b: Record<BuildPin, string>): Record<string, string> {
  const [git = '', gitSum = ''] = b.git.split('@sha256:');
  const [ttyd = '', ttydSum = ''] = b.ttyd.split('@sha256:');
  const [pctx = '', pctxSum = ''] = b.pctx.split('@sha256:');
  const [cbm = '', cbmSum = ''] = b['codebase-memory-mcp'].split('@sha256:');
  const [rtk = '', rtkSum = ''] = b['rtk-oss'].split('@sha256:');
  return {
    NODE_IMAGE: b.node,
    GIT_VERSION: git,
    GIT_SHA256: gitSum,
    TTYD_VERSION: ttyd,
    TTYD_SHA256: ttydSum,
    PCTX_VERSION: pctx,
    PCTX_SHA256: pctxSum,
    CBM_VERSION: cbm,
    CBM_SHA256: cbmSum,
    RTK_VERSION: rtk,
    RTK_SHA256: rtkSum,
  };
}

// The code index's version (codebase-memory-mcp's pin without its checksum).
export function codeIndexVersion(b: Record<BuildPin, string>): string {
  return b['codebase-memory-mcp'].split('@sha256:')[0] ?? '';
}

// Whether a program's `--version` output names `version` exactly (0.62.0, not 0.62.01 or 10.62.0).
export function names(output: string | null, version: string): boolean {
  if (!output || !version) return false;
  const exact = version.replaceAll('.', '\\.');
  return new RegExp(`(^|[^\\w.])v?${exact}(?!\\.?\\w)`).test(output);
}

// Which pinned image an image reference is of (same registry and repository), if any.
export function pinnedAs(ref: string, images: Record<PinnedImage, string>): PinnedImage | undefined {
  const want = parseImage(ref);
  return IMAGES.find((n) => {
    const got = parseImage(images[n]);
    return got.registry === want.registry && got.repo === want.repo;
  });
}
