// A test file that moved keeps its measured time: bun's --timings deals the shards by the times main measured, keyed
// by path, and a file it has no time for is dealt blind, so a change that moves many tests would pile them onto one
// shard. Each rename since `base` copies the old path's time to the new one in the timings file, in place.
// Usage: bun scripts/ci/timings-moved.ts <timings file> <base>   (base: a ref; `origin/main...HEAD` style ranges too)
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

export interface Timings {
  version: 1;
  files: Record<string, number>; // a test file's path -> its time in ms
}

// `git diff --name-status` lines of renames ("R097\told\tnew") as [old, new] pairs.
export function renames(nameStatus: string): [string, string][] {
  return nameStatus
    .split('\n')
    .map((line) => line.split('\t'))
    .filter((parts): parts is [string, string, string] => parts.length === 3 && (parts[0] ?? '').startsWith('R'))
    .map(([, from, to]) => [from, to]);
}

// The timings with each moved file's time under its new path too; a new path that was measured keeps its own.
export function carried(timings: Timings, moves: [string, string][]): Timings {
  const files = { ...timings.files };
  for (const [from, to] of moves) {
    const ms = timings.files[from];
    if (ms !== undefined && files[to] === undefined) files[to] = ms;
  }
  return { ...timings, files };
}

if (import.meta.main) {
  const [file = '', base = ''] = process.argv.slice(2);
  if (!file || !base) throw new Error('usage: timings-moved.ts <timings file> <base>');
  if (!existsSync(file)) process.exit(0); // nothing measured yet: nothing to carry
  const range = base.includes('...') ? base : `${base}...HEAD`;
  const diff = execFileSync(
    'git',
    ['diff', '--name-status', '-M', '--diff-filter=R', range, '--', 'tests', 'apps', 'packages'],
    {
      encoding: 'utf8',
    },
  );
  const moves = renames(diff);
  const timings = JSON.parse(readFileSync(file, 'utf8')) as Timings;
  writeFileSync(file, `${JSON.stringify(carried(timings, moves), null, 2)}\n`);
  process.stdout.write(`timings: ${moves.length} moved file(s) keep their time\n`);
}
