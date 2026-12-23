// Where newer versions of what agentlab runs come from (npm, GitHub releases and tags, Node's index, image registries),
// and which one to take: the newest published at least GRACE_MS ago (a supply-chain rule: a bad release is usually
// pulled within days). Used by the host's dependency upgrade and each agent's tools updater.
import { z } from 'zod';
import { fetched } from '../io/http.ts';

export const GRACE_MS = 7 * 24 * 3600 * 1000;

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface Feeds {
  npm: string; // registry base
  github: string; // api base
  node: string; // nodejs.org/dist base
  pypi: string; // PyPI's JSON API base
  fetch: Fetch;
}

export const FEEDS: Feeds = {
  npm: 'https://registry.npmjs.org',
  github: 'https://api.github.com',
  node: 'https://nodejs.org/dist',
  pypi: 'https://pypi.org/pypi',
  fetch: fetched,
};

export interface Published {
  version: string; // x.y.z[-pre]
  at: number; // epoch ms
  tag: string; // as its source names it (v1.2.3, bun-v1.2.3, 1.2.3-stable)
  digest?: string; // sha256:<hex> of the release asset asked for, when GitHub knows it
}

export const newer = (a: string, b: string): boolean => Bun.semver.order(a, b) > 0;

// The newest of `list` past `current` that has been out for the grace period; undefined when there is none.
export function pick(
  list: readonly Published[],
  current: string,
  now = Date.now(),
  grace = GRACE_MS,
): Published | undefined {
  let best: Published | undefined;
  for (const p of list) {
    if (now - p.at < grace || !newer(p.version, current)) continue;
    if (!best || newer(p.version, best.version)) best = p;
  }
  return best;
}

export async function getJson(feeds: Feeds, url: string): Promise<unknown> {
  const res = await feeds.fetch(url, { headers: { accept: 'application/json', 'user-agent': 'agentlab-updates' } });
  if (!res.ok) throw new Error(`${url}: ${res.status} ${res.statusText}`);
  return res.json();
}

// A version tag's shape: what stands around its numbers, and how many there are (v3.3.4, 2.0.2-stable, 9.2.0-alpine).
export interface Shape {
  prefix: string;
  parts: number;
  suffix: string;
}

const SHAPED = /^(\D*?)(\d+(?:\.\d+)*)(.*)$/;

export function shapeOf(tag: string): Shape | null {
  const m = SHAPED.exec(tag);
  if (!m) return null;
  return { prefix: m[1] ?? '', parts: (m[2] ?? '').split('.').length, suffix: m[3] ?? '' };
}

// The version a tag of `shape` carries; null for a tag of another shape (a beta beside a stable, a slim variant).
export function versionIn(tag: string, shape: Shape): string | null {
  const m = SHAPED.exec(tag);
  if (!m || m[1] !== shape.prefix || m[3] !== shape.suffix) return null;
  const version = m[2] ?? '';
  return version.split('.').length === shape.parts ? version : null;
}

export function tagFor(shape: Shape, version: string): string {
  return `${shape.prefix}${version}${shape.suffix}`;
}

const Packument = z.object({ time: z.record(z.string(), z.string()).default({}) });

// Every version of an npm package with when it was published.
export async function npmVersions(feeds: Feeds, name: string): Promise<Published[]> {
  const meta = Packument.parse(await getJson(feeds, `${feeds.npm}/${name.replace('/', '%2f')}`));
  return Object.entries(meta.time)
    .filter(([v]) => /^\d+\.\d+\.\d+/.test(v))
    .map(([v, at]) => ({ version: v, at: Date.parse(at), tag: v }));
}

const PypiProject = z.object({
  releases: z.record(z.string(), z.array(z.object({ upload_time_iso_8601: z.string(), yanked: z.boolean() }))),
});

// Every plain x.y.z version of a PyPI project with when its first file was uploaded; yanked ones left out.
export async function pypiVersions(feeds: Feeds, name: string): Promise<Published[]> {
  const meta = PypiProject.parse(await getJson(feeds, `${feeds.pypi}/${name}/json`));
  return Object.entries(meta.releases).flatMap(([v, files]) => {
    const times = files.filter((f) => !f.yanked).map((f) => Date.parse(f.upload_time_iso_8601));
    return /^\d+\.\d+\.\d+$/.test(v) && times.length ? [{ version: v, at: Math.min(...times), tag: v }] : [];
  });
}

const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;

const Releases = z.array(
  z.object({
    tag_name: z.string(),
    published_at: z.string().nullable(),
    prerelease: z.boolean(),
    draft: z.boolean(),
    assets: z.array(z.object({ name: z.string(), digest: z.string().nullable().optional() })).default([]),
  }),
);

// A repo's published, non-prerelease GitHub releases whose tag is plain x.y.z (after an optional v, or the `prefix`
// pattern; before an optional `suffix` pattern, as -stable), each with the digest of `asset` when asked for. `pages`
// of 100: nightly builds can bury the releases (T3).
export async function githubReleases(
  feeds: Feeds,
  repo: string,
  opts: { prefix?: string; suffix?: string; asset?: string; pages?: number } = {},
): Promise<Published[]> {
  const out: Published[] = [];
  const after = opts.suffix ? `(?:${opts.suffix})?` : '';
  const plain = new RegExp(`^${opts.prefix ?? 'v?'}(\\d+\\.\\d+\\.\\d+)${after}$`);
  for (let page = 1; page <= (opts.pages ?? 1); page++) {
    const url = `${feeds.github}/repos/${repo}/releases?per_page=100&page=${page}`;
    const releases = Releases.parse(await getJson(feeds, url));
    for (const r of releases) {
      const version = plain.exec(r.tag_name)?.[1];
      if (r.draft || r.prerelease || !r.published_at || !version) continue;
      const listed = opts.asset ? r.assets.find((a) => a.name === opts.asset)?.digest : undefined;
      const digest = listed && SHA256_DIGEST.test(listed) ? listed : undefined; // it reaches a shell: only its own form
      out.push({ version, at: Date.parse(r.published_at), tag: r.tag_name, ...(digest ? { digest } : {}) });
    }
    if (releases.length < 100) break;
  }
  return out;
}

const Tags = z.array(z.object({ name: z.string(), commit: z.object({ sha: z.string() }) }));
const Commit = z.object({ commit: z.object({ committer: z.object({ date: z.string() }) }) });

// The newest plain vX.Y.Z tag of a repo without releases (git) past `current` and the grace period: the tag's commit
// date stands for its release date, asked for the newest few only.
export async function githubTag(
  feeds: Feeds,
  repo: string,
  current: string,
  now = Date.now(),
): Promise<Published | undefined> {
  const tags = Tags.parse(await getJson(feeds, `${feeds.github}/repos/${repo}/tags?per_page=100`));
  const fresh = tags
    .map((t) => ({ version: /^v(\d+\.\d+\.\d+)$/.exec(t.name)?.[1] ?? '', tag: t.name, sha: t.commit.sha }))
    .filter((t) => t.version && newer(t.version, current))
    .sort((a, b) => Bun.semver.order(b.version, a.version))
    .slice(0, 5);
  for (const t of fresh) {
    const c = Commit.parse(await getJson(feeds, `${feeds.github}/repos/${repo}/commits/${t.sha}`));
    const at = Date.parse(c.commit.committer.date);
    if (now - at >= GRACE_MS) return { version: t.version, at, tag: t.tag };
  }
  return undefined;
}

const Commits = z.array(z.object({ sha: z.string(), commit: z.object({ committer: z.object({ date: z.string() }) }) }));

// The newest commit of a repo's default branch past the grace period, for a pin by commit (simbox): undefined when
// `current` is that commit or newer than it.
export async function githubHead(
  feeds: Feeds,
  repo: string,
  current: string,
  now = Date.now(),
): Promise<string | undefined> {
  const commits = Commits.parse(await getJson(feeds, `${feeds.github}/repos/${repo}/commits?per_page=100`));
  const aged = commits.findIndex((c) => now - Date.parse(c.commit.committer.date) >= GRACE_MS);
  const at = commits.findIndex((c) => c.sha === current);
  return aged >= 0 && (at < 0 || at > aged) ? commits[aged]?.sha : undefined;
}

const NodeIndex = z.array(z.object({ version: z.string(), date: z.string() }));

// Node.js releases from nodejs.org's index (Docker Hub's push dates move whenever an official image is rebuilt).
export async function nodeVersions(feeds: Feeds): Promise<Published[]> {
  const index = NodeIndex.parse(await getJson(feeds, `${feeds.node}/index.json`));
  return index.map((r) => ({ version: r.version.replace(/^v/, ''), at: Date.parse(r.date), tag: r.version }));
}

// An image reference's parts: registry host, repository path, tag and pinned digest.
export interface ImageRef {
  registry: string;
  repo: string;
  tag: string;
  digest: string;
}

// The one rule for a reference: `name[:tag][@digest]`, where a colon after the last slash starts the tag (not a registry port).
export function splitImage(ref: string): { named: string; name: string; tag: string; digest: string } {
  const [named = '', digest = ''] = ref.split('@');
  const colon = named.lastIndexOf(':');
  const hasTag = colon > named.lastIndexOf('/');
  return { named, name: hasTag ? named.slice(0, colon) : named, tag: hasTag ? named.slice(colon + 1) : '', digest };
}

export function parseImage(ref: string): ImageRef {
  const { name, tag: written, digest } = splitImage(ref);
  const tag = written || 'latest';
  const first = name.split('/')[0] ?? '';
  if (name.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost')) {
    return { registry: first, repo: name.slice(first.length + 1), tag, digest };
  }
  return { registry: 'registry-1.docker.io', repo: name.includes('/') ? name : `library/${name}`, tag, digest };
}

// The reference as written, with another tag (and digest, when the original was pinned by one).
export function withTag(ref: string, tag: string, digest = ''): string {
  return `${splitImage(ref).name}:${tag}${digest ? `@${digest}` : ''}`;
}

const MANIFESTS = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

// The digest an image tag points at in its registry (anonymous pull token, as `docker pull` gets), or null when the
// registry has no such tag.
export async function registryDigest(feeds: Feeds, ref: string): Promise<string | null> {
  const img = parseImage(ref);
  const url = `https://${img.registry}/v2/${img.repo}/manifests/${img.tag}`;
  const ask = (auth?: string): Promise<Response> =>
    feeds.fetch(url, { method: 'HEAD', headers: { accept: MANIFESTS, ...(auth ? { authorization: auth } : {}) } });
  let res = await ask();
  if (res.status === 401) {
    const challenge = res.headers.get('www-authenticate') ?? '';
    const param = (k: string): string => new RegExp(`${k}="([^"]*)"`).exec(challenge)?.[1] ?? '';
    const realm = param('realm');
    if (!realm) throw new Error(`${url}: 401 without a token realm`);
    const q = new URLSearchParams({ service: param('service'), scope: `repository:${img.repo}:pull` });
    const got = z
      .object({ token: z.string().optional(), access_token: z.string().optional() })
      .parse(await getJson(feeds, `${realm}?${q.toString()}`));
    res = await ask(`Bearer ${got.token ?? got.access_token ?? ''}`);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${url}: ${res.status} ${res.statusText}`);
  return res.headers.get('docker-content-digest');
}

// What was tried and failed, kept so the same version is not tried again; `previous` is what runs instead.
export const HoldSchema = z.object({
  version: z.string(),
  previous: z.string().optional(),
  check: z.string(), // which check failed (install, test, deploy, health, version, download...)
  log: z.string().default(''), // its last lines
  at: z.number(), // epoch ms
});
export type Hold = z.infer<typeof HoldSchema>;

export const Holds = z.record(z.string(), HoldSchema);

export const tail = (text: string, lines = 30): string => text.trim().split('\n').slice(-lines).join('\n');

const STEP_WORDS: Record<string, string> = {
  lint: 'Lint',
  typecheck: 'The type check',
  'format:check': 'The format check',
  boundaries: 'The boundaries check',
  verify: 'Verify',
  test: 'A test',
  web: 'A web test',
  install: 'Install',
  download: 'The download',
};

// A failed check's log said in one sentence: which step failed and its first error, with where it is when the log
// says ("Lint failed: apps/x.ts:12 void operator is useless here (no-meaningless-void-operator)").
export function firstError(check: string, log: string): string {
  const lines = log.split('\n').map((l) => l.trim());
  const script = lines.map((l) => /^error: script "([^"]+)" exited/.exec(l)?.[1]).find((s) => s && s !== 'verify');
  const step = STEP_WORDS[script ?? check] ?? `The ${script ?? check} check`;
  // oxlint: "x plugin(rule): message", then ",-[path:line:col]"
  for (const [i, l] of lines.entries()) {
    const lint = /^[x×] (?:[\w-]+\()?([\w-]+)\)?: (.+)$/.exec(l);
    if (!lint) continue;
    const at = lines
      .slice(i + 1, i + 4)
      .map((n) => /^,-\[(.+?):(\d+):\d+\]/.exec(n))
      .find(Boolean);
    return `${step} failed: ${at ? `${at[1]}:${at[2]} ` : ''}${lint[2]} (${lint[1]})`;
  }
  // a type error ("path(line,col): error TS1: ...", "path:line:col - error TS1: ...") or a failed test ("(fail) name")
  const typed = lines.find((l) => /error TS\d+:/.test(l));
  if (typed) return `${step} failed: ${typed}`;
  const failedTest = lines.find((l) => l.startsWith('(fail) '));
  if (failedTest) return `${step} failed: ${failedTest.slice('(fail) '.length)}`;
  const said = lines.find((l) => /\berror\b/i.test(l) && !/exited with code|^Finished|^Main process/.test(l));
  return said ? `${step} failed: ${said.replace(/^error:\s*/i, '')}` : `${step} failed.`;
}
