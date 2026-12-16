// What a change can reach, so its checks run only that: a pull request's diff, or a dependency change between two
// trees (the host's deps-upgrade job: its base and a candidate, apps/backend/src/features/deps); a merge group and main
// run everything.
// Usage: bun scripts/ci/affected.ts [base | --deps-dirs <before> <after>]   (base: the PR's base branch; neither
// means everything). Prints one line per output and appends them to $GITHUB_OUTPUT:
//   tests   the folders under tests/ whose tests run ("all", or a space-separated list, or "" for none)
//   lint    the workspace folders the type-aware lint checks, the same way (a file's lint reads its imports' types)
//   web     the web app's checks (apps/web, its design system packages/ui, their tests in tests/web and tests/ui, and
//           .oxlintrc.web.json; it reads @agentlab/core)
//   e2e     the browser suite        shell   shellcheck
//   images  a JSON list of the images to build
// Imports between workspace members follow their package.json (scripts/boundaries.ts holds every import to it), so a
// change in a member reaches every member that depends on it and their tests in tests/<x>/ (a change there alone, only
// those). A test that reads a file outside its own folder (cluster.example.json, host/, cli/...) is why any change
// outside apps/<x>/, packages/<x>/ and tests/<x>/ selects every test: those reads are invisible to the graph.
// tests/support is every test's harness, and tests/arch holds the scripts' own tests.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
// by path: this runs before anything is installed
import { importGraph } from '../../packages/platform/src/imports.ts';
import { workspaceMembers, type Member } from '../../packages/platform/src/workspace.ts';

export type { Member };

const ROOT = join(import.meta.dir, '..', '..');
// the agent image (image/Dockerfile) and the services' images (apps/backend/docker/<name>.Dockerfile)
const IMAGES = ['image', 'gate', 'hub', 'docket', 'companion', 'channels'] as const;
const BACKEND = 'apps/backend';
const WEB = 'apps/web';
const UI = 'packages/ui';

const members = (root = ROOT): Member[] => workspaceMembers(root);

// A member's tests outside it: tests/<its folder's name> (tests/platform for packages/platform)
const testsOf = (dir: string): string => `tests/${dir.split('/').at(-1) ?? ''}`;

// The workspace's test folders under tests/ (tests/web and tests/ui are the web output's, not bun test's, and
// tests/support is the harness)
export function testFolders(root = ROOT): string[] {
  const top = join(root, 'tests');
  if (!existsSync(top)) return [];
  return readdirSync(top, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !['web', 'ui', 'support'].includes(e.name))
    .map((e) => `tests/${e.name}`)
    .sort();
}

// The members a change in `changed` reaches: those members and every member that depends on one, transitively.
export function reached(all: Member[], changed: Set<string>): Set<string> {
  const byName = new Map(all.map((m) => [m.name, m]));
  const hit = new Set(changed);
  let grew = true;
  while (grew) {
    grew = false;
    for (const m of all) {
      if (hit.has(m.dir)) continue;
      if (m.deps.some((d) => hit.has(byName.get(d)?.dir ?? ''))) {
        hit.add(m.dir);
        grew = true;
      }
    }
  }
  return hit;
}

export interface Selection {
  tests: string;
  lint: string;
  web: boolean;
  e2e: boolean;
  shell: boolean;
  images: string[];
}

const EVERYTHING: Selection = { tests: 'all', lint: 'all', web: true, e2e: true, shell: true, images: [...IMAGES] };

// Files whose change can reach anything: the toolchain, the CI itself, the test harness and the root configs.
const GLOBAL = [
  /^\.github\//,
  /^scripts\/(ci\/|lint\/|test-watch\.ts|check\.sh)/,
  /^tests\/support\//,
  /^(package\.json|bun\.lock|bunfig\.toml|tsconfig\.json|\.oxlintrc\.json|\.bun-version|versions\.json|\.dockerignore)$/,
];

const ARCH = 'tests/arch';

// The files a deploy target of the backend runs: its entry file's imports, and the folders it reads at run time.
export type Reach = (target: string) => { files: ReadonlySet<string>; folders: string[] };

const entryOf = (target: string) => `${BACKEND}/src/entry/${target}.ts`;

// The files each target's entry reaches in the checkout, read once per target.
function entryReach(root = ROOT): Reach {
  let graph: ReturnType<typeof importGraph> | undefined;
  const seen = new Map<string, ReadonlySet<string>>();
  return (target) => {
    if (!seen.has(target)) {
      graph ??= importGraph(root);
      seen.set(target, new Set(graph.reach([entryOf(target)])));
    }
    return { files: seen.get(target) ?? new Set(), folders: [`${BACKEND}/drizzle/${target}/`] };
  };
}

// `testDirs`: the test folders under tests/ (testFolders()); each belongs to the member it is named after, but
// tests/arch, which tests scripts/. `reach`: what a backend target runs (its entry's imports), read from the checkout.
export function select(
  files: string[],
  all: Member[],
  testDirs: string[] = [],
  reach: Reach = entryReach(),
): Selection {
  if (files.some((f) => GLOBAL.some((g) => g.test(f)))) return EVERYTHING;
  const dirs = new Set(all.map((m) => m.dir));
  // the member folder holding `f` (packages/platform holds packages/platform/src/changes/table.ts), else ''
  const memberOf = (f: string) => [...dirs].find((d) => f.startsWith(`${d}/`)) ?? '';
  // a member's tests under tests/ run and lint with it; a change to them alone reaches only them
  const ownTests = new Set(all.map((m) => testsOf(m.dir)).filter((t) => testDirs.includes(t)));
  const testsOfAll = (members: string[]) => members.map(testsOf).filter((t) => ownTests.has(t));
  const withTests = (members: string[]) => [...members, ...testsOfAll(members)];
  const testsIn = (f: string) => [...ownTests, ARCH].find((t) => testDirs.includes(t) && f.startsWith(`${t}/`)) ?? '';
  const touched = [...new Set(files.map(testsIn).filter(Boolean))];
  // the web app and its design system are members whose checks are the web output's (Vitest, their own lint), never
  // the workspace's bun test
  const webApp = (f: string) => f.startsWith(`${WEB}/`) || f.startsWith(`${UI}/`);
  const webTests = (f: string) => /^tests\/(web|ui)\//.test(f) || f === '.oxlintrc.web.json';
  const browser = (f: string) => /^tests\/web\/([^/]+\/e2e|support)\/|^tests\/web\/playwright\.config\.ts$/.test(f);
  // the hub's tests hold the web app's API types to the contracts; the browser suite is the e2e output's
  const outside = files.filter((f) => !dirs.has(memberOf(f)) && !webTests(f) && !testsIn(f));
  const inMembers = new Set(files.map(memberOf).filter((d) => dirs.has(d)));
  if (files.some((f) => f.startsWith(`${WEB}/`))) inMembers.add(BACKEND);
  const hit = reached(all, inMembers);
  const workspace = (dirs: Iterable<string>) => [...dirs].filter((d) => d !== WEB && d !== UI);
  // anything else outside the members (scripts/, host/, cli/, image/, skills/...) may be read by a test: all of them
  const tests = outside.some((f) => !/^(docs\/|[^/]+\.md$)/.test(f))
    ? 'all'
    : [...new Set([...testsOfAll(workspace(hit)), ...touched])].sort().join(' ');
  // the lint reads only imports: the members a member change reaches, and scripts/ (it imports members) with any,
  // and the scripts' own tests with scripts/
  const changed = new Set(files.map(memberOf).filter((d) => dirs.has(d)));
  const linted = withTests(workspace(reached(all, changed)));
  if (linted.length || files.some((f) => f.startsWith('scripts/') && /\.tsx?$/.test(f))) {
    linted.push('scripts');
    if (testDirs.includes(ARCH)) linted.push(ARCH);
  }
  const lint = [...new Set([...linted, ...touched])].sort().join(' ');
  const web = hit.has(WEB) || files.some(webTests);
  const installs = files.some((f) => dirs.has(memberOf(f)) && f.endsWith('/package.json'));
  const backendInstalls = files.some(
    (f) => f.endsWith('/package.json') && (f.startsWith(`${BACKEND}/`) || f.startsWith('packages/')),
  );
  // a change reaches a backend target when it is in the files its entry imports or in a folder it reads
  const backendFiles = files.filter(
    (f) => (f.startsWith(`${BACKEND}/`) || f.startsWith('packages/')) && !f.endsWith('/package.json'),
  );
  const reaches = (target: string) => {
    if (!backendFiles.length) return false;
    const run = reach(target);
    return backendFiles.some((f) => run.files.has(f) || run.folders.some((d) => f.startsWith(d)));
  };
  // the browser suite runs the hub and Docket
  const e2e = files.some((f) => webApp(f) || browser(f)) || backendInstalls || ['hub', 'docket'].some(reaches);
  const shell = files.some(
    (f) => !f.endsWith('.ts') && !f.endsWith('.tsx') && !f.endsWith('.md') && !f.endsWith('.json'),
  );
  // An image is built for what changes how it builds: its Dockerfile, what it installs from (a member's package.json),
  // and its own build inputs. Source alone builds the same steps, which typecheck and the tests check here; the merge
  // queue builds every image anyway. The browser suite builds the hub's and Docket's images whenever it runs. The
  // gate's, hub's, Docket's and channels' images hold only the runtime (their code is a release, release.ts): only their
  // Dockerfile builds them, and an install that changes is tried by the release the channels live test builds.
  const dockerfile = (name: string) => `${BACKEND}/docker/${name}.Dockerfile`;
  const runtimeOnly = new Set<(typeof IMAGES)[number]>(['gate', 'hub', 'docket', 'channels']);
  const own: Record<(typeof IMAGES)[number], (f: string) => boolean> = {
    image: (f) => f.startsWith('image/') || f.startsWith('host/valkey/'),
    gate: (f) => f === dockerfile('gate'),
    hub: (f) => f === dockerfile('hub'),
    docket: (f) => f === dockerfile('docket'),
    companion: (f) =>
      f === dockerfile('companion') ||
      f === `${BACKEND}/docker/companion-launcher.ts` ||
      f === 'apps/agentctl/src/features/companions/prebuild.cli.ts',
    channels: (f) => f === dockerfile('channels'),
  };
  // the channels image is also run against its far ends (tests/backend/channels/e2e), over a release built from the
  // checkout: for any change that reaches the channels entry, and for any install
  const live = (img: (typeof IMAGES)[number]) => img === 'channels' && (reaches('channels') || installs);
  const images = IMAGES.filter((img) => (installs && !runtimeOnly.has(img)) || files.some(own[img]) || live(img));
  return { tests, lint, web, e2e, shell, images };
}

// --- dependency changes -------------------------------------------------------------------------------------------
// A dependency change moves versions in the files that select() treats as reaching anything (versions.json, the root
// package.json, bun.lock, .bun-version); read key by key, each reaches less:
// - a new Bun, a lock moved with no manifest, or anything but a version moved in them: everything;
// - an image pin in versions.json: the stacks' render tests (tests/agentctl, they read every pin); Valkey's also the
//   agent image and the tests that run on a real Valkey; a build pin: the render tests and the agent image;
// - lefthook, which only a person's push hook runs: nothing;
// - a root tool only the linter runs: the workspace's and the web app's lint; the browser suite's own (Playwright):
//   that suite and the web app's checks (they type its tests); any other root package: every test and the lints.
// The rest of the change (members' manifests, the web app's among them) goes through select().

const PUSH_ONLY = new Set(['lefthook']);
const LINT_ONLY = new Set(['oxlint', 'oxlint-tsgolint']);
const BROWSER_ONLY = new Set(['@playwright/test', '@axe-core/playwright']);
const RENDERS = 'tests/agentctl';
const KEYED = new Set(['versions.json', 'package.json', 'bun.lock', '.bun-version']);

// A file before the change or after it; undefined where it does not exist.
export type Reader = (at: 'before' | 'after', path: string) => string | undefined;

const NOTHING: Selection = { tests: '', lint: '', web: false, e2e: false, shell: false, images: [] };

const folders = (list: string): string[] => list.split(' ').filter(Boolean);

function union(a: Selection, b: Selection): Selection {
  const merge = (x: string, y: string): string =>
    x === 'all' || y === 'all' ? 'all' : [...new Set([...folders(x), ...folders(y)])].sort().join(' ');
  return {
    tests: merge(a.tests, b.tests),
    lint: merge(a.lint, b.lint),
    web: a.web || b.web,
    e2e: a.e2e || b.e2e,
    shell: a.shell || b.shell,
    images: IMAGES.filter((i) => a.images.includes(i) || b.images.includes(i)),
  };
}

const parsed = (text: string | undefined): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

const table = (value: unknown): Record<string, string> =>
  typeof value === 'object' && value !== null ? (value as Record<string, string>) : {};

const moved = (was: Record<string, string>, now: Record<string, string>): string[] =>
  [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((k) => was[k] !== now[k]);

// Whether two JSON objects differ in anything but the tables named.
function otherThan(was: Record<string, unknown>, now: Record<string, unknown>, tables: string[]): boolean {
  const rest = (o: Record<string, unknown>) =>
    JSON.stringify(
      Object.entries(o)
        .filter(([k]) => !tables.includes(k))
        .sort(([a], [b]) => a.localeCompare(b)),
    );
  return rest(was) !== rest(now);
}

// What the versions moved in the keyed files reach, or everything.
function keyed(files: string[], read: Reader, valkey: string[]): Selection {
  const changed = (path: string) => files.includes(path) && read('before', path) !== read('after', path);
  if (changed('.bun-version')) return EVERYTHING;
  let out = NOTHING;
  const add = (more: Partial<Selection>) => {
    out = union(out, { ...NOTHING, ...more });
  };
  if (changed('versions.json')) {
    const was = parsed(read('before', 'versions.json'));
    const now = parsed(read('after', 'versions.json'));
    if (otherThan(was, now, ['images', 'builds'])) return EVERYTHING;
    const images = moved(table(was['images']), table(now['images']));
    if (images.length) add({ tests: RENDERS });
    if (images.includes('valkey')) add({ tests: [RENDERS, ...valkey].join(' '), images: ['image'] });
    if (moved(table(was['builds']), table(now['builds'])).length) add({ tests: RENDERS, images: ['image'] });
  }
  if (changed('package.json')) {
    const was = parsed(read('before', 'package.json'));
    const now = parsed(read('after', 'package.json'));
    if (otherThan(was, now, ['dependencies', 'devDependencies'])) return EVERYTHING;
    const versions = (m: Record<string, unknown>) => ({ ...table(m['dependencies']), ...table(m['devDependencies']) });
    const tools = moved(versions(was), versions(now));
    if (tools.some((t) => BROWSER_ONLY.has(t))) add({ web: true, e2e: true });
    const rest = tools.filter((t) => !BROWSER_ONLY.has(t) && !PUSH_ONLY.has(t));
    if (rest.length) add({ lint: 'all', web: true });
    if (rest.some((t) => !LINT_ONLY.has(t))) add({ tests: 'all' });
  }
  // a lock that moved with no manifest moving is none of the upgrade's: everything
  if (changed('bun.lock') && !files.some((f) => f.endsWith('package.json') && changed(f))) return EVERYTHING;
  return out;
}

// What a dependency change reaches: `files` (the files it changed) read through `read`, `valkey` the test folders
// that run on a real Valkey.
export function upgrade(
  files: string[],
  read: Reader,
  all: Member[],
  valkey: string[],
  testDirs: string[] = [],
  reach?: Reach,
): Selection {
  return union(
    keyed(files, read, valkey),
    select(
      files.filter((f) => !KEYED.has(f)),
      all,
      testDirs,
      reach,
    ),
  );
}

const git = (...args: string[]): string => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });

const lines = (out: string): string[] => out.split('\n').filter(Boolean);

function changedFiles(base: string): string[] {
  return lines(git('diff', '--name-only', `origin/${base}...HEAD`));
}

// The test folders with a test on a real Valkey: a source that reads AGENTLAB_TEST_QUEUE, in the folder or in the
// member it is named after.
function queueUsers(root: string): string[] {
  const reads = (dir: string) =>
    existsSync(join(root, dir)) &&
    readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' }).some(
      (f) =>
        /\.tsx?$/.test(f) &&
        !f.split('/').includes('node_modules') &&
        readFileSync(join(root, dir, f), 'utf8').includes('AGENTLAB_TEST_QUEUE'),
    );
  const named = new Map(members(root).map((m) => [testsOf(m.dir), m.dir]));
  return testFolders(root).filter((t) => reads(t) || reads(named.get(t) ?? t));
}

// A dependency change between two trees (the host's base and a candidate): the dependency files that differ.
export function dependencyDirs(before: string, after: string): Selection {
  const read: Reader = (at, path) => {
    const file = join(at === 'before' ? before : after, path);
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  };
  const all = members(after);
  const manifests = [...members(before), ...all].map((m) => `${m.dir}/package.json`);
  const files = [...new Set([...KEYED, ...manifests])].filter((f) => read('before', f) !== read('after', f)).sort();
  return upgrade(files, read, all, queueUsers(after), testFolders(after), entryReach(after));
}

if (import.meta.main) {
  const base = process.argv[2] ?? '';
  const [before, after] = process.argv.slice(3);
  const deps = base === '--deps-dirs';
  if (deps && (!before || !after)) throw new Error('usage: affected.ts --deps-dirs <before> <after>');
  const files = base && !deps ? changedFiles(base) : [];
  let picked = EVERYTHING;
  if (deps) picked = dependencyDirs(before ?? '', after ?? '');
  else if (base) picked = select(files, members(), testFolders());
  const lines = [
    `tests=${picked.tests}`,
    `lint=${picked.lint}`,
    `web=${picked.web}`,
    `e2e=${picked.e2e}`,
    `shell=${picked.shell}`,
    `images=${JSON.stringify(picked.images)}`,
  ];
  let said = 'everything (no base: not a pull request or a dependency change)';
  if (deps) said = `a dependency change from ${before ?? ''} to ${after ?? ''}`;
  else if (base) said = `${files.length} changed file(s) against ${base}`;
  console.log(said);
  for (const l of lines) console.log(`  ${l}`);
  if (process.env['GITHUB_OUTPUT']) appendFileSync(process.env['GITHUB_OUTPUT'], `${lines.join('\n')}\n`);
}
