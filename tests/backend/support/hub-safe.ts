// A feature the hub (or the agent's Accounts) loads for its tables or types opens no companion.db and makes no folder when
// it is loaded: the companion registers its config at start, so loading is all the others do.
import { expect } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SRC = join(import.meta.dir, '../../../apps/backend/src/features');

// Loads the feature's index in a process of its own and prints what `show` makes of it; the files it made, if any, are
// listed.
export async function loadsNothing(feature: string, show: string): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), `${feature}-hub-`));
  try {
    const index = JSON.stringify(join(SRC, feature, 'index.ts'));
    const proc = Bun.spawn(['bun', '-e', `const f = await import(${index}); console.log(${show})`], {
      env: { ...process.env, COMPANION_DATA: join(root, 'data'), COMPANION_FILES: join(root, 'files') },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect(err).toBe('');
    expect(code).toBe(0);
    expect(readdirSync(root)).toEqual([]);
    return out;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
