// Where newer versions come from, each taken only once it has been published for the grace period (@agentlab/platform/releases):
// npm packages (Drizzle on its rc/beta line), Bun from its GitHub releases, and the third-party pins in versions.json:
// images by their project's GitHub releases (Node's from nodejs.org), each new tag checked to exist in its registry,
// and what the agent image builds from (git by its tags, ttyd, pctx, codebase-memory-mcp and rtk-oss by their releases).
import {
  FEEDS,
  GRACE_MS,
  githubHead,
  githubReleases,
  githubTag,
  newer,
  nodeVersions,
  npmVersions,
  parseImage,
  pick,
  registryDigest,
  shapeOf,
  tagFor,
  withTag,
  type Feeds,
  type Published,
} from '@agentlab/platform/releases';
import { escapeRegExp } from '@agentlab/platform/utils/text';

export { GRACE_MS };
export type Sources = Feeds;
export const SOURCES: Sources = FEEDS;

export const PRERELEASE_LINE = new Set(['drizzle-orm', 'drizzle-kit']); // the owner wants their newest rc/beta

// Each pinned image's project on GitHub, whose releases date its versions; 'node' reads nodejs.org's index.
export const IMAGE_FEEDS: Record<string, string> = {
  bark: 'Finb/bark-server',
  cloudflared: 'cloudflare/cloudflared',
  filebrowser: 'gtsteffaniak/filebrowser',
  gowa: 'aldinokemal/go-whatsapp-web-multidevice',
  node: 'node',
  tinyauth: 'tinyauthapp/tinyauth',
  traefik: 'traefik/traefik',
  valkey: 'valkey-io/valkey',
};
export const PCTX_ASSET = 'pctx-x86_64-unknown-linux-gnu.tar.gz';
// the static build: it runs on any glibc, whatever the agent image's base
export const CBM_ASSET = 'codebase-memory-mcp-linux-amd64-portable.tar.gz';
export const RTK_ASSET = 'rtk-oss-x86_64-unknown-linux-musl.tar.gz'; // the Apache-2.0 edition, a static build

export const TTYD_ASSET = 'ttyd.x86_64';
export const GIT_SUMS = 'https://www.kernel.org/pub/software/scm/git/sha256sums.asc'; // kernel.org's list for git's tarballs

// `version` pinned with the checksum a project's published list gives `file` (`<hex>  <file>` lines, as sha256sum prints
// them, signed in clear text or not); undefined when the list is not there or names none, so a pin never goes without one.
async function pinned(src: Sources, version: string, listUrl: string, file: string): Promise<string | undefined> {
  const res = await src.fetch(listUrl, { headers: { 'user-agent': 'agentlab-updates' } });
  if (!res.ok) return undefined;
  for (const line of (await res.text()).split('\n')) {
    const listed = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/.exec(line);
    if (listed?.[2] === file) return `${version}@sha256:${listed[1]}`;
  }
  return undefined;
}

// The newest version of an npm package past `current` and older than the grace period, or undefined.
export async function npmCandidate(
  src: Sources,
  name: string,
  current: string,
  now = Date.now(),
): Promise<string | undefined> {
  const line = PRERELEASE_LINE.has(name) ? /^\d+\.\d+\.\d+-(rc|beta)[.\d]*$/ : /^\d+\.\d+\.\d+$/;
  const all = (await npmVersions(src, name)).filter((p) => line.test(p.version));
  return pick(all, current, now)?.version;
}

// The newest Bun release past `current` older than the grace period.
export async function bunCandidate(src: Sources, current: string, now = Date.now()): Promise<string | undefined> {
  return pick(await githubReleases(src, 'oven-sh/bun', { prefix: 'bun-v' }), current, now)?.version;
}

const STABLE = /^\d+\.\d+\.\d+$/;

// The newest image of `name` past the pinned `ref` and the grace period, in the pin's tag shape (2.0.2-stable moves
// to 2.1.0-stable, never to a beta), that its registry has; pinned by digest when `ref` is.
export async function imageCandidate(
  src: Sources,
  name: string,
  ref: string,
  now = Date.now(),
): Promise<string | undefined> {
  const feed = IMAGE_FEEDS[name];
  const img = parseImage(ref);
  const shape = shapeOf(img.tag);
  if (!feed || shape?.parts !== 3) return undefined;
  const current = /(\d+\.\d+\.\d+)/.exec(img.tag)?.[1] ?? '';
  const published: Published[] =
    feed === 'node'
      ? await nodeVersions(src)
      : await githubReleases(src, feed, { prefix: `v?`, suffix: shape.suffix ? escapeRegExp(shape.suffix) : '' });
  // stable releases only: Node's index lists its alphas and release candidates too
  const aged = published
    .filter((p) => STABLE.test(p.version) && newer(p.version, current) && now - p.at >= GRACE_MS)
    .sort((a, b) => Bun.semver.order(b.version, a.version));
  for (const p of aged) {
    const next = withTag(ref, tagFor(shape, p.version));
    const digest = await registryDigest(src, next);
    if (digest) return img.digest ? withTag(ref, tagFor(shape, p.version), digest) : next;
  }
  return undefined;
}

// The newest version of one of the agent image's build pins past `current`, with its archive's checksum (git, ttyd, pctx,
// codebase-memory-mcp, rtk-oss). A git or ttyd pin from before checksums has its own version offered again with one.
export async function buildCandidate(
  src: Sources,
  name: string,
  current: string,
  now = Date.now(),
): Promise<string | undefined> {
  if (name === 'node') return imageCandidate(src, 'node', current, now);
  if (name === 'git') {
    const [version = '', sum = ''] = current.split('@sha256:');
    const next = (await githubTag(src, 'git/git', version, now))?.version ?? (sum ? undefined : version);
    return next ? pinned(src, next, GIT_SUMS, `git-${next}.tar.xz`) : undefined;
  }
  if (name === 'ttyd') {
    const [version = '', sum = ''] = current.split('@sha256:');
    const next = pick(await githubReleases(src, 'tsl0922/ttyd'), version, now)?.version ?? (sum ? undefined : version);
    const sums = `https://github.com/tsl0922/ttyd/releases/download/${next}/SHA256SUMS`;
    return next ? pinned(src, next, sums, TTYD_ASSET) : undefined;
  }
  if (name === 'simbox') return githubHead(src, 'anshpay/simbox', current, now);
  if (name === 'x86sim') {
    const got = pick(await githubReleases(src, 'x86sim/x86sim'), current.replace(/^v/, ''), now);
    return got ? `v${got.version}` : undefined;
  }
  if (name === 'pctx') {
    const [version = ''] = current.split('@');
    const got = pick(await githubReleases(src, 'portofcontext/pctx', { asset: PCTX_ASSET }), version, now);
    return got?.digest ? `${got.version}@${got.digest}` : undefined;
  }
  if (name === 'codebase-memory-mcp') {
    const [version = ''] = current.split('@');
    const got = pick(await githubReleases(src, 'DeusData/codebase-memory-mcp', { asset: CBM_ASSET }), version, now);
    return got?.digest ? `${got.version}@${got.digest}` : undefined;
  }
  if (name === 'rtk-oss') {
    const [version = ''] = current.split('@');
    const got = pick(await githubReleases(src, 'rtk-ai/rtk', { asset: RTK_ASSET }), version, now);
    return got?.digest ? `${got.version}@${got.digest}` : undefined;
  }
  return undefined;
}
