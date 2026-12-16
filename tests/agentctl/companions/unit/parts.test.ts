// What the companion template is made of, from the repo itself.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ENTRY } from '#agentctl/src/features/companions/utils/template.ts';
import { companionsWith } from '#tests/agentctl/support/companions.ts';
import { tempDir } from '#tests/agentctl/support/helpers.ts';

const REPO = join(import.meta.dir, '..', '..', '..', '..');
let dir = '';
let done: () => void = () => undefined;

beforeEach(() => {
  [dir, done] = tempDir();
});
afterEach(() => {
  done();
});

test('the template holds the lookup worker the companion starts, which no import reaches', async () => {
  const { build } = companionsWith();
  expect((await Effect.runPromise(build.parts())).code).toContain(
    'apps/backend/src/features/channels/utils/lookup-worker.ts',
  );
});

test("the assembled template resolves the code's @/ imports on its own, so the companion's module graph loads", async () => {
  const tree = join(dir, 'template');
  await Effect.runPromise(companionsWith().build.writeTemplate(tree));
  symlinkSync(join(REPO, 'node_modules'), join(tree, 'node_modules'));
  const run = Bun.spawnSync([process.execPath, '-e', `await import('./${ENTRY}')`], {
    cwd: tree,
    stderr: 'pipe',
  });
  expect(run.stderr.toString()).toBe('');
  expect(run.exitCode).toBe(0);
});
