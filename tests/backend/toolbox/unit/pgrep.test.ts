// image/pgrep: finds other programs, never the command that asks.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

let bin = '';
beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), 'pgrep-'));
  copyFileSync(join(import.meta.dir, '..', '..', '..', '..', 'image', 'pgrep'), join(bin, 'pgrep'));
  symlinkSync('pgrep', join(bin, 'pkill'));
});
afterAll(() => {
  rmSync(bin, { recursive: true, force: true });
});
const run = (script: string) =>
  Bun.spawnSync(['bash', '-c', script], {
    env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}` },
    timeout: 10_000,
  });

test('a loop that waits for a program by its command line ends with the program', () => {
  const name = `up-${basename(bin)}`;
  const waits = `(exec -a ${name} sleep 0.5) & sleep 0.1; pgrep -f ${name} >/dev/null && echo found; while pgrep -f ${name} >/dev/null; do sleep 0.1; done; echo over`;
  const p = run(waits);
  expect([p.exitCode, p.stdout.toString()]).toEqual([0, 'found\nover\n']);
});

test('pkill ends the program and not the shell it is typed in', () => {
  const name = `srv-${basename(bin)}`;
  const p = run(`(exec -a ${name} sleep 9) & sleep 0.1; pkill -9 -f ${name}; wait; echo still here`);
  expect([p.exitCode, p.stdout.toString()]).toEqual([0, 'still here\n']);
});
