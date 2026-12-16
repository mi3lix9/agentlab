// `companion test <name>` on a fresh checkout of the template: the template as a release builds it (prebuild.cli.ts),
// then the two commands it runs (bun install --frozen-lockfile, bun test) on a few test files that between them need
// the guard (preload), the migrations, a fixture, a package and the shared harness. A test that reaches what the
// template does not ship, or a guard that imports another app, fails here, not in a companion's checkout.
import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = join(import.meta.dir, '..', '..', '..', '..');

const SUBSET = [
  'tests/backend/channels/unit/migration.test.ts', // the migrations, read by path
  'tests/backend/companions/unit/settings-service.test.ts', // a fixture, read by path
  'tests/backend/core/unit/text.test.ts', // a package
  'tests/backend/briefs/unit/errand-harness.test.ts', // the shared harness and every support file it imports
];

const dir = mkdtempSync(join(tmpdir(), 'companion-template-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function run(cmd: string[], cwd: string): Promise<{ code: number; text: string }> {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, text: out + err };
}

test('the template, built and installed from its own lock, passes its tests', async () => {
  const template = join(dir, 'template');
  const built = await run(
    [process.execPath, join(REPO, 'apps/agentctl/src/features/companions/prebuild.cli.ts'), '--to', template],
    REPO,
  );
  expect(built.text).toContain('companion template built');
  for (const file of SUBSET) expect(existsSync(join(template, file))).toBe(true);
  const installed = await run([process.execPath, 'install', '--frozen-lockfile'], template);
  expect(installed.code).toBe(0);
  const tested = await run([process.execPath, 'test', ...SUBSET], template);
  expect(tested.text).toMatch(/ [1-9]\d* pass/);
  expect(tested.text).not.toMatch(/ [1-9]\d* (fail|error)/);
  expect(tested.code).toBe(0);
}, 60_000);
