import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  dependencyDirs,
  reached,
  select,
  upgrade,
  type Member,
  type Reach,
  type Reader,
} from '#scripts/ci/affected.ts';

const temp: string[] = [];
afterAll(() => {
  for (const d of temp) rmSync(d, { recursive: true, force: true });
});

const ws: Member[] = [
  { name: '@agentlab/files', dir: 'packages/files', deps: [] },
  { name: '@agentlab/core', dir: 'packages/core', deps: [] },
  { name: '@agentlab/queue', dir: 'packages/queue', deps: ['@agentlab/core'] },
  { name: '@agentlab/backend', dir: 'apps/backend', deps: ['@agentlab/queue', '@agentlab/files', '@agentlab/core'] },
  { name: '@agentlab/ui', dir: 'packages/ui', deps: [] },
  { name: '@agentlab/web', dir: 'apps/web', deps: ['@agentlab/core', '@agentlab/ui'] },
];

// What each backend target's entry reaches, as the import graph would tell it
const RUNS: Record<string, string[]> = {
  hub: [
    'apps/backend/src/entry/hub.ts',
    'apps/backend/src/features/pages/index.ts',
    'packages/core/src/hub.ts',
    'packages/files/src/index.ts',
  ],
  docket: ['apps/backend/src/entry/docket.ts', 'apps/backend/src/features/boards/index.ts'],
  gate: ['apps/backend/src/entry/gate.ts', 'apps/backend/src/gate/app.ts'],
  channels: ['apps/backend/src/entry/channels.ts', 'apps/backend/src/channels/actor.ts', 'packages/chat/src/slack.ts'],
};
const reach: Reach = (target) => ({
  files: new Set(RUNS[target]),
  folders: [`apps/backend/drizzle/${target}/`],
});
const pick = (files: string[], members: Member[] = ws, dirs: string[] = []) => select(files, members, dirs, reach);

test('a change reaches its member and every member that depends on it, transitively', () => {
  expect([...reached(ws, new Set(['packages/core']))].sort()).toEqual([
    'apps/backend',
    'apps/web',
    'packages/core',
    'packages/queue',
  ]);
  expect([...reached(ws, new Set(['apps/backend']))]).toEqual(['apps/backend']);
});

// the test folders under tests/: one per member that has tests, and the scripts' own
const TESTS = ['tests/arch', 'tests/backend', 'tests/core', 'tests/files', 'tests/queue'];

test('a member change runs the test folders it reaches, without the web app or the image builds', () => {
  const s = pick(['packages/files/src/index.ts'], ws, TESTS);
  expect(s.tests).toBe('tests/backend tests/files');
  expect(s.web).toBe(false);
  expect(s.e2e).toBe(true); // the hub imports files
  expect(s.images).toEqual([]);
  // the backend's tests run for any of its files, the browser suite only for what the hub and Docket run
  const gate = pick(['apps/backend/src/gate/app.ts'], ws, TESTS);
  expect([gate.tests, gate.e2e]).toEqual(['tests/backend', false]);
  // a member without tests runs none
  expect(pick(['packages/ui/src/marks.tsx'], ws, TESTS).tests).toBe('');
});

test('the browser suite runs for a file the hub or Docket imports, or a folder they read, and for an install', () => {
  expect(pick(['apps/backend/src/features/boards/index.ts']).e2e).toBe(true);
  expect(pick(['apps/backend/drizzle/hub/0001_init.sql']).e2e).toBe(true);
  expect(pick(['apps/backend/drizzle/gate/0001_init.sql']).e2e).toBe(false);
  expect(pick(['apps/backend/src/channels/actor.ts']).e2e).toBe(false);
  expect(pick(['apps/backend/package.json']).e2e).toBe(true);
});

test('the lint checks the members a change reaches and scripts/, never for the web app, a test fixture or docs', () => {
  expect(pick(['packages/files/src/index.ts']).lint).toBe('apps/backend packages/files scripts');
  expect(pick(['scripts/boundaries.ts']).lint).toBe('scripts');
  expect(pick(['scripts/boundaries.ts'], ws, TESTS).lint).toBe('scripts tests/arch');
  for (const f of ['apps/web/src/api/client.ts', 'cluster.example.json', 'host/install', 'docs/architecture.md'])
    expect(pick([f]).lint).toBe('');
  expect(pick(['tests/web/inbox/unit/NeedsYou.test.tsx']).lint).toBe('');
  // a contract the web app reads: the members it reaches, but not the web app, which the web part lints
  expect(pick(['packages/core/src/hub.ts']).lint).toBe('apps/backend packages/core packages/queue scripts');
  expect(pick(['bun.lock']).lint).toBe('all');
});

test('a member’s tests under tests/ run and lint with it, and a change to them alone reaches only them', () => {
  const testDirs = ['tests/core', 'tests/backend'];
  const s = pick(['packages/core/src/ids.ts'], ws, testDirs);
  expect(s.tests).toBe('tests/backend tests/core');
  expect(s.lint).toBe('apps/backend packages/core packages/queue scripts tests/backend tests/core');
  const t = pick(['tests/backend/hub/screens/unit/screens.test.ts'], ws, testDirs);
  expect(t.tests).toBe('tests/backend');
  expect(t.lint).toBe('tests/backend');
  expect(t.e2e).toBe(false);
  // the scripts' own tests alone reach only them
  expect(pick(['tests/arch/ci/unit/deal.test.ts'], ws, TESTS).tests).toBe('tests/arch');
  // the harness every test loads reaches every test; a folder no member is named after is outside every member
  expect(pick(['tests/support/guard.ts'], ws, testDirs).tests).toBe('all');
  expect(pick(['tests/other/x/unit/x.test.ts'], ws, testDirs).tests).toBe('all');
});

test('an image builds when how it builds changes: its Dockerfile, its own inputs, or what any member installs', () => {
  expect(pick(['apps/backend/docker/gate.Dockerfile']).images).toEqual(['gate']);
  expect(pick(['apps/backend/docker/channels.Dockerfile']).images).toEqual(['channels']);
  expect(pick(['apps/backend/docker/companion-launcher.ts']).images).toEqual(['companion']);
  expect(pick(['host/valkey/Dockerfile']).images).toEqual(['image']);
  // the runtime-only images (the code is a release) are built for their Dockerfile alone: an install is tried by the
  // release the channels live test builds
  expect(pick(['apps/web/vite.config.ts']).images).toEqual([]);
  expect(pick(['apps/backend/package.json']).images).toEqual(['image', 'companion', 'channels']);
  // the web app installs from the one lockfile with the rest: its manifest is every install's
  expect(pick(['apps/web/package.json']).images).toEqual(['image', 'companion', 'channels']);
});

test('the channels image, run against its far ends, builds for any change its entry reaches', () => {
  expect(pick(['packages/chat/src/slack.ts']).images).toEqual(['channels']);
  expect(pick(['apps/backend/src/channels/actor.ts']).images).toEqual(['channels']);
  expect(pick(['apps/backend/src/gate/app.ts']).images).toEqual([]);
});

test('a file outside the members that a test may read runs every test', () => {
  for (const f of ['cluster.example.json', 'host/install', 'skills/agentlab/references/access.md', 'cli/agentctl'])
    expect(pick([f]).tests).toBe('all');
});

test('the CI, the toolchain and the root configs run everything', () => {
  const roots = ['.github/workflows/ci.yml', 'bun.lock', 'tests/support/guard.ts', 'tsconfig.json', '.bun-version'];
  for (const f of [...roots, 'scripts/lint/agentlab-plugin.ts']) {
    const s = pick([f]);
    expect([s.tests, s.web, s.e2e, s.shell, s.images.length]).toEqual(['all', true, true, true, 6]);
  }
});

test("the web app runs its own checks, the backend's tests (they read its fixtures) and the browser", () => {
  const s = pick(['apps/web/src/api/client.ts'], ws, TESTS);
  expect(s.tests).toBe('tests/backend');
  expect([s.web, s.e2e]).toEqual([true, true]);
  expect(s.images).toEqual([]);
});

test('the design system and the web lint config run the web checks only; the design system the browser too', () => {
  const ui = pick(['packages/ui/src/marks.tsx']);
  expect([ui.tests, ui.lint, ui.web, ui.e2e, ui.images]).toEqual(['', '', true, true, []]);
  const config = pick(['.oxlintrc.web.json']);
  expect([config.tests, config.lint, config.web, config.e2e, config.images]).toEqual(['', '', true, false, []]);
});

test("the web app's checks also run for a change that reaches the contracts it reads", () => {
  const s = pick(['packages/core/src/hub.ts'], ws, TESTS);
  expect([s.web, s.e2e]).toEqual([true, true]);
  expect(s.tests).toBe('tests/backend tests/core tests/queue');
  expect(pick(['packages/files/src/index.ts']).web).toBe(false);
});

test('the browser specs run the browser suite and the web checks (they type and lint them); docs run nothing', () => {
  const e2e = pick(['tests/web/docket/e2e/docket.spec.ts']);
  expect([e2e.tests, e2e.web, e2e.e2e, e2e.images]).toEqual(['', true, true, []]);
  expect(pick(['tests/web/support/e2e.ts']).e2e).toBe(true);
  const unit = pick(['tests/web/inbox/unit/NeedsYou.test.tsx', 'tests/ui/theme/unit/theme.test.ts']);
  expect([unit.tests, unit.web, unit.e2e, unit.images]).toEqual(['', true, false, []]);
  const docs = pick(['docs/architecture.md', 'README.md']);
  expect([docs.tests, docs.web, docs.e2e, docs.shell, docs.images]).toEqual(['', false, false, false, []]);
});

test('a shell script runs shellcheck and, outside the members, every test', () => {
  const s = pick(['image/agent-git']);
  expect([s.shell, s.tests, s.images]).toEqual([true, 'all', ['image']]);
});

// --- dependency commits ---

const VERSIONS = {
  images: { bark: 'finab/bark-server:v2.3.9', valkey: 'valkey/valkey:9.2.0-alpine' },
  builds: { node: 'node:26.13.1-bookworm' },
};
const ROOT_MANIFEST = {
  name: 'agentlab',
  workspaces: ['packages/*', 'packages/kernel/*', 'apps/*'],
  devDependencies: { '@types/bun': '1.4.5', 'oxlint-tsgolint': '7.0.2008' },
};
const BEFORE: Record<string, string> = {
  'versions.json': JSON.stringify(VERSIONS),
  'package.json': JSON.stringify(ROOT_MANIFEST),
  'packages/core/package.json': JSON.stringify({ name: '@agentlab/core', dependencies: { zod: '4.6.7' } }),
  'bun.lock': '{}',
  '.bun-version': '1.4.5',
};
const VALKEY = ['tests/backend', 'tests/queue'];

// The change: BEFORE with `after` written over it; its diff is the files `after` changes.
function commit(after: Record<string, string>) {
  const read: Reader = (at, path) => (at === 'after' ? (after[path] ?? BEFORE[path]) : BEFORE[path]);
  return upgrade(Object.keys(after), read, ws, VALKEY, TESTS, reach);
}
const pin = (kind: 'images' | 'builds', name: string, to: string) => ({
  'versions.json': JSON.stringify({ ...VERSIONS, [kind]: { ...VERSIONS[kind], [name]: to } }),
});
const tools = (devDependencies: Record<string, string>) => ({
  'package.json': JSON.stringify({ ...ROOT_MANIFEST, devDependencies }),
});
const none = { tests: '', lint: '', web: false, e2e: false, shell: false, images: [] };

test('a notification server’s image pin runs the stacks’ render tests alone', () => {
  expect(commit(pin('images', 'bark', 'finab/bark-server:v2.4.0'))).toEqual({ ...none, tests: 'tests/agentctl' });
});

test('Valkey’s pin also runs the agent image and the tests on a real Valkey; a build pin the agent image', () => {
  expect(commit(pin('images', 'valkey', 'valkey/valkey:9.2.1-alpine'))).toEqual({
    ...none,
    tests: 'tests/agentctl tests/backend tests/queue',
    images: ['image'],
  });
  expect(commit(pin('builds', 'node', 'node:26.14.0-bookworm'))).toEqual({
    ...none,
    tests: 'tests/agentctl',
    images: ['image'],
  });
});

test('a member’s package runs what select() gives its manifest: the members it reaches, the lint, every image', () => {
  const zod = commit({
    'packages/core/package.json': JSON.stringify({ name: '@agentlab/core', dependencies: { zod: '4.7.0' } }),
    'bun.lock': '{"zod": "4.7.0"}',
  });
  expect(zod).toEqual(pick(['packages/core/package.json'], ws, TESTS));
  expect(zod.tests).toBe('tests/backend tests/core tests/queue');
});

test('a root tool only the linter runs runs the lints alone; the browser suite’s its checks; another every test', () => {
  const lints = { ...none, lint: 'all', web: true };
  expect(commit(tools({ '@types/bun': '1.4.5', 'oxlint-tsgolint': '7.0.2009' }))).toEqual(lints);
  expect(commit(tools({ '@types/bun': '1.4.6', 'oxlint-tsgolint': '7.0.2008' }))).toEqual({ ...lints, tests: 'all' });
  const playwright = { ...ROOT_MANIFEST.devDependencies, '@playwright/test': '1.65.0' };
  expect(commit(tools(playwright))).toEqual({ ...none, web: true, e2e: true });
});

test('lefthook, which only a person’s push hook runs, reaches no check', () => {
  const before = { ...ROOT_MANIFEST.devDependencies, lefthook: '2.2.4' };
  const read: Reader = (at, path) =>
    path === 'package.json'
      ? JSON.stringify({
          ...ROOT_MANIFEST,
          devDependencies: { ...before, lefthook: at === 'after' ? '2.2.5' : '2.2.4' },
        })
      : BEFORE[path];
  expect(upgrade(['package.json'], read, ws, VALKEY, TESTS, reach)).toEqual(none);
});

test('a new Bun, a lock moved with no manifest, or more than versions moved in a keyed file runs everything', () => {
  const everything = pick(['bun.lock'], ws, TESTS);
  expect(commit({ '.bun-version': '1.4.6' })).toEqual(everything);
  expect(commit({ 'bun.lock': '{"moved": true}' })).toEqual(everything);
  expect(commit({ 'package.json': JSON.stringify({ ...ROOT_MANIFEST, scripts: { x: 'y' } }) })).toEqual(everything);
  expect(commit({ 'versions.json': JSON.stringify({ ...VERSIONS, other: {} }) })).toEqual(everything);
  expect(commit({ '.github/workflows/ci.yml': 'x', ...pin('builds', 'node', 'n') })).toEqual(everything);
});

test('a change between two trees (the host’s base and a candidate) is read the same way, Valkey’s users found', () => {
  const tree = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'affected-'));
    temp.push(root);
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    return root;
  };
  const files = {
    ...BEFORE,
    'packages/queue/package.json': JSON.stringify({ name: '@agentlab/queue', dependencies: { bullmq: '6.7.10' } }),
    'packages/queue/src/testing.ts': "process.env['AGENTLAB_TEST_QUEUE']",
    'tests/queue/jobs/unit/jobs.test.ts': '',
    'apps/backend/package.json': JSON.stringify({
      name: '@agentlab/backend',
      dependencies: { '@agentlab/queue': '*' },
    }),
    'tests/backend/jobs/integration/jobs.test.ts': "process.env['AGENTLAB_TEST_QUEUE']",
    'tests/core/ids/unit/ids.test.ts': '',
  };
  const before = tree(files);
  expect(dependencyDirs(before, tree(files))).toEqual(none);
  const contracts = JSON.stringify({ name: '@agentlab/core', dependencies: { zod: '4.7.0' } });
  expect(dependencyDirs(before, tree({ ...files, 'packages/core/package.json': contracts })).tests).toBe('tests/core');
  // a test folder on a real Valkey: its own tests read the socket, or the member it tests does
  const valkey = dependencyDirs(before, tree({ ...files, ...pin('images', 'valkey', 'valkey/valkey:9.2.1-alpine') }));
  expect(valkey.tests).toBe('tests/agentctl tests/backend tests/queue');
  const queue = JSON.stringify({ name: '@agentlab/queue', dependencies: { bullmq: '6.8.0' } });
  expect(dependencyDirs(before, tree({ ...files, 'packages/queue/package.json': queue })).tests).toBe(
    'tests/backend tests/queue',
  );
});
