// The release's prebuilt companion template: the previous release's when nothing it is made of changed.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { companionsWith } from '#tests/agentctl/support/companions.ts';
import { tempDir } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

let dir = '';
let done: () => void = () => undefined;
let runs = 0;

// the template's build over the real commands, which counts the ones it runs
const { build } = companionsWith({
  util: {
    run: (cmd, opts) => {
      runs++;
      return utilWith().run(cmd, opts);
    },
  },
});
const prebuild = (dst: string, previous: string | null): Promise<'built' | 'reused'> =>
  Effect.runPromise(build.prebuild(dst, previous));
const templateKey = (repo?: string): Promise<string> => Effect.runPromise(build.templateKey(repo));

beforeEach(() => {
  [dir, done] = tempDir();
  runs = 0;
});
afterEach(() => {
  done();
});

test('a template made under the same key is copied from the previous release, never assembled or locked again', async () => {
  const first = join(dir, 'first', 'companion-template');
  const second = join(dir, 'second', 'companion-template');
  expect(await prebuild(first, null)).toBe('built');
  expect(readFileSync(`${first}.key`, 'utf8').trim()).toBe(await templateKey());
  expect(existsSync(join(first, 'bun.lock'))).toBe(true);
  // the guard it preloads reaches no other app, and the migrations the database code reads by path are there
  expect(readFileSync(join(first, 'bunfig.toml'), 'utf8')).toContain('preload = ["./tests/support/guard.ts"]');
  expect(readFileSync(join(first, 'tests/support/guard.ts'), 'utf8')).not.toContain('#agentctl');
  expect(existsSync(join(first, 'apps/backend/drizzle/channels'))).toBe(true);
  runs = 0;
  expect(await prebuild(second, first)).toBe('reused');
  expect(runs).toBe(0); // no `bun install --lockfile-only`
  expect(readFileSync(join(second, 'bun.lock'), 'utf8')).toBe(readFileSync(join(first, 'bun.lock'), 'utf8'));
  expect(readFileSync(`${second}.key`, 'utf8')).toBe(readFileSync(`${first}.key`, 'utf8'));
});

test('a previous template made under another key, or none, is built again', async () => {
  const first = join(dir, 'first', 'companion-template');
  await prebuild(first, null);
  writeFileSync(`${first}.key`, 'an older key\n');
  expect(await prebuild(join(dir, 'second', 'companion-template'), first)).toBe('built');
  expect(await prebuild(join(dir, 'third', 'companion-template'), join(dir, 'missing'))).toBe('built');
});

// A small repo: the backend with the companion's entry, a package it imports, one it does not, and the hub's entry.
function repo(name: string, edits: Record<string, string> = {}): string {
  const files: Record<string, string> = {
    'package.json': '{"workspaces":["apps/*","packages/*"]}',
    'bun.lock': 'lock',
    'bunfig.toml': '',
    'apps/backend/package.json': '{"name":"@agentlab/backend","dependencies":{"@agentlab/core":"workspace:*"}}',
    'apps/backend/src/entry/companion.ts': `import '../companion/main.ts';\ncompanion();`,
    'apps/backend/src/companion/main.ts': `import '@agentlab/core';\nmain();`,
    'apps/backend/src/entry/hub.ts': `import '../hub/main.ts';\nhub();`,
    'apps/backend/src/hub/main.ts': 'main();',
    'tests/backend/companion/a.test.ts': `import '../../../apps/backend/src/companion/main.ts';\ntest();`,
    'packages/core/package.json': '{"name":"@agentlab/core"}',
    'packages/core/src/index.ts': 'core();',
    'packages/ui/package.json': '{"name":"@agentlab/ui"}',
    'packages/ui/src/index.ts': 'ui();',
    ...edits,
  };
  const root = join(dir, name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

test('the key moves with the companion, its tests, the packages it imports and the lock, and with nothing else', async () => {
  const key = await templateKey(repo('a'));
  expect(await templateKey(repo('hub', { 'apps/backend/src/hub/main.ts': 'main(2);' }))).toBe(key); // another target's
  expect(await templateKey(repo('ui', { 'packages/ui/src/index.ts': 'ui(2);' }))).toBe(key); // not imported by it
  expect(
    await templateKey(repo('code', { 'apps/backend/src/companion/main.ts': `import '@agentlab/core';\nmain(2);` })),
  ).not.toBe(key);
  expect(await templateKey(repo('tests', { 'tests/backend/companion/a.test.ts': 'test(2);' }))).not.toBe(key);
  expect(await templateKey(repo('core', { 'packages/core/src/index.ts': 'core(2);' }))).not.toBe(key);
  expect(await templateKey(repo('lock', { 'bun.lock': 'lock 2' }))).not.toBe(key);
  expect(await templateKey(repo('bunfig', { 'bunfig.toml': 'x' }))).not.toBe(key);
});
