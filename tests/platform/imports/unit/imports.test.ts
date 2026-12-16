// The files a program reaches through its imports: what an agent command is bundled from, and what apply can run.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importedFiles } from '#packages/platform/src/imports.ts';

const REPO = join(import.meta.dir, '..', '..', '..', '..');
let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'platform-imports-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const all = { 'package.json': '{"workspaces":["apps/*","packages/*"]}', ...files };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

test('relative imports are followed, in every form, once each, and a cycle ends', () => {
  const root = tree({
    'apps/a/src/main.ts': `import { b } from './b.ts';\nexport * from './c.ts';\nconst d = await import('./d.ts');\nimport 'node:fs';\nimport 'bun:sqlite';`,
    'apps/a/src/b.ts': `import './main.ts';\nexport const b = 1;`,
    'apps/a/src/c.ts': 'export const c = 1;',
    'apps/a/src/d.ts': 'export const d = 1;',
    'apps/a/src/unused.ts': 'export const u = 1;',
  });
  expect(importedFiles(root, ['apps/a/src/main.ts'])).toEqual([
    'apps/a/src/b.ts',
    'apps/a/src/c.ts',
    'apps/a/src/d.ts',
    'apps/a/src/main.ts',
  ]);
});

test("an app's @/ imports are its own src, and a `#` import is what the root's package.json maps it to", () => {
  const root = tree({
    'package.json': '{"workspaces":["apps/*","packages/*"],"imports":{"#a/*":"./apps/a/*"}}',
    'apps/a/src/main.ts': `import { b } from '@/utils/b.ts';\nimport '#a/src/utils/c.ts';\nconsole.log(b);`,
    'apps/a/src/utils/b.ts': `import '@/utils/d.ts';\nexport const b = 1;`,
    'apps/a/src/utils/c.ts': 'export const c = 1;',
    'apps/a/src/utils/d.ts': 'export const d = 1;',
    'apps/other/src/utils/d.ts': 'export const d = 2;',
  });
  expect(importedFiles(root, ['apps/a/src/main.ts'])).toEqual([
    'apps/a/src/main.ts',
    'apps/a/src/utils/b.ts',
    'apps/a/src/utils/c.ts',
    'apps/a/src/utils/d.ts',
  ]);
});

test("a file a module starts by new URL('<path>', import.meta.url) is reached, a computed or missing one is not", () => {
  const root = tree({
    'apps/a/src/main.ts': [
      `const w = new Worker(new URL('worker.ts', import.meta.url).href);`,
      `const x = new Worker(new URL("./sub/other.ts", import.meta.url));`,
      `const y = new Worker(new URL('../shared.ts', import.meta.url).href);`,
      `const z = new URL(\`./\${name}.ts\`, import.meta.url);`,
      `const m = new URL('missing.ts', import.meta.url);`,
      `const e = new URL('./unused.ts', 'https://example.com');`,
    ].join('\n'),
    'apps/a/src/worker.ts': `import './dep.ts';`,
    'apps/a/src/dep.ts': 'export const d = 1;',
    'apps/a/src/sub/other.ts': 'export const o = 1;',
    'apps/a/shared.ts': 'export const s = 1;',
    'apps/a/src/unused.ts': 'export const u = 1;',
  });
  expect(importedFiles(root, ['apps/a/src/main.ts'])).toEqual([
    'apps/a/shared.ts',
    'apps/a/src/dep.ts',
    'apps/a/src/main.ts',
    'apps/a/src/sub/other.ts',
    'apps/a/src/worker.ts',
  ]);
});

test('every file the repo starts by new URL is reached from the file that starts it', () => {
  const src = 'apps/backend/src';
  expect(importedFiles(REPO, [`${src}/features/channels/utils/link.ts`])).toContain(
    `${src}/features/channels/utils/lookup-worker.ts`,
  );
  expect(importedFiles(REPO, ['apps/agentctl/src/core/steps.ts'])).toContain('apps/agentctl/src/core/spinner.ts');
});

test('a type-only import adds nothing, a data file is hashed and not read as code', () => {
  const root = tree({
    'apps/a/src/main.ts': `import type { T } from './types.ts';\nimport data from './data.json' with { type: 'json' };`,
    'apps/a/src/types.ts': 'export type T = 1;',
    'apps/a/src/data.json': '{"x": 1}',
  });
  expect(importedFiles(root, ['apps/a/src/main.ts'])).toEqual(['apps/a/src/data.json', 'apps/a/src/main.ts']);
});

test('a workspace package that is not installed here counts by its whole folder, a third-party one by nothing', () => {
  const root = tree({
    'apps/a/src/main.ts': `import { x } from '@agentlab/lib/src/x.ts';\nimport { z } from 'zod';`,
    'apps/a/package.json': '{"name":"@agentlab/a"}',
    'packages/lib/package.json': '{"name":"@agentlab/lib"}',
    'packages/lib/src/x.ts': `import './y.ts';`,
    'packages/lib/src/y.ts': 'export const y = 1;',
    'packages/lib/src/z.ts': 'export const z = 1;',
    'packages/other/package.json': '{"name":"@agentlab/other"}',
  });
  expect(importedFiles(root, ['apps/a/src/main.ts'])).toEqual([
    'apps/a/src/main.ts',
    'packages/lib/package.json',
    'packages/lib/src/x.ts',
    'packages/lib/src/y.ts',
    'packages/lib/src/z.ts',
  ]);
});

test("in this repo a command reaches its own files and the packages' files it imports, not its neighbours'", () => {
  const src = 'apps/backend/src';
  const docket = importedFiles(REPO, [`${src}/entry/agent-tools/docket-mcp.ts`]);
  expect(docket).toContain(`${src}/core/stdio-relay.ts`);
  expect(docket).not.toContain(`${src}/features/cleanup/agent.jobs.ts`);
  expect(docket.some((f) => f.startsWith('node_modules/'))).toBe(false);
  const worker = importedFiles(REPO, [`${src}/entry/agent-tools/agent-worker.ts`]);
  expect(worker).toContain(`${src}/features/cleanup/agent.jobs.ts`);
  // the toolbox's commands start on every use: none of them loads the worker's queue
  expect(importedFiles(REPO, [`${src}/entry/agent-tools/agent-git-worktree.ts`])).not.toContain(
    `${src}/features/cleanup/agent.jobs.ts`,
  );
  expect(worker).not.toContain(`${src}/core/stdio-relay.ts`);
});

test('a file left out is not entered, and nothing only it reaches comes in', () => {
  const root = tree({
    'apps/a/src/main.ts': `import './kept.ts';\nimport './left.ts';`,
    'apps/a/src/kept.ts': 'export const k = 1;',
    'apps/a/src/left.ts': `import './only-left.ts';`,
    'apps/a/src/only-left.ts': 'export const o = 1;',
  });
  expect(importedFiles(root, ['apps/a/src/main.ts'], ['apps/a/src/left.ts'])).toEqual([
    'apps/a/src/kept.ts',
    'apps/a/src/main.ts',
  ]);
});

test('in this repo apply reaches the code that deploys, not the update that runs it', () => {
  const src = 'apps/agentctl/src';
  const apply = importedFiles(REPO, [`${src}/features/apply/command.ts`]);
  expect(apply).toContain(`${src}/features/stacks/utils/deploy.ts`);
  expect(apply).not.toContain(`${src}/features/updates/command.ts`);
  expect(apply).not.toContain(`${src}/features/doctor/command.ts`);
  // the program that builds a release is the launcher's, no part of what an apply does
  expect(apply).toContain(`${src}/features/stacks/utils/layout.ts`);
  expect(apply).not.toContain(`${src}/features/stacks/release.cli.ts`);
});
