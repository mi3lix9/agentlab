// The test runs the dependency job makes of the folders its change can affect, read from the layout under tests/.
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { DepsTreeService } from '#backend/src/features/deps/tree.service.ts';

const files = Effect.runSync(DepsTreeService.make);
const testUnits = (dir: string, folders: readonly string[]) => Effect.runSync(files.testUnits(dir, folders));

const root = mkdtempSync(join(tmpdir(), 'deps-units-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const put = (rel: string): void => {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), '');
};

for (const n of [1, 2]) put(`tests/small/feature/unit/${n}.test.ts`);
// 14 files in features, one beside them; the harness and an e2e-only feature hold no unit of their own
for (const feature of ['jobs', 'deps', 'gate'])
  for (const n of [1, 2, 3, 4]) put(`tests/big/${feature}/unit/${n}.test.ts`);
put('tests/big/jobs/e2e/live.test.ts');
put('tests/big/live/e2e/only.test.ts');
put('tests/big/support/host/helpers.test.ts');
put('tests/big/loose.test.ts');
put('tests/big/utils/unit/one.test.ts');
put('tests/big/node_modules/pkg/skipped.test.ts');

test('a folder of many tests is run one feature at a time, a small one as it is', () => {
  expect(testUnits(root, ['tests/small', 'tests/big'])).toEqual([
    'tests/small',
    'tests/big/deps',
    'tests/big/gate',
    'tests/big/jobs',
    'tests/big/loose.test.ts',
    'tests/big/utils',
  ]);
});
