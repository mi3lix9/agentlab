// The hub loads the tasks feature to read companion.db's tables: loading it opens no companion.db and makes no folder.
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'tasks-hub-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const FEATURE = join(import.meta.dir, '../../../../apps/backend/src/features/tasks/index.ts');

test('loading the tasks opens nothing of a companion', async () => {
  const data = join(root, 'data');
  const proc = Bun.spawn(
    ['bun', '-e', `const t = await import(${JSON.stringify(FEATURE)}); console.log(Object.keys(t.schema).join())`],
    {
      env: { ...process.env, COMPANION_DATA: data, COMPANION_FILES: join(root, 'files') },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  expect(err).toBe('');
  expect(code).toBe(0);
  expect(out).toContain('tasks');
  expect(readdirSync(root)).toEqual([]);
});
