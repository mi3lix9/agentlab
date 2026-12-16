// Deals work to shards by weight, heaviest first, each to the shard with the least so far: every item lands in exactly
// one shard, new ones too, and the heavy ones are spread out, never side by side. The browser suite's tests
// (e2e-shard.ts) and the lint's folders are dealt this way. Usage:
//   bun scripts/ci/deal.ts <n> <me> [--times <file>] <path...>   prints shard me's paths (--units: its units)
//   bun scripts/ci/deal.ts measure [--config <file>] <path...>   prints each path's lint time, as a times file
//                                                                (--units: the paths are units already, as dealt)
// The lint shards on main measure their own units after linting them, and the timings job merges the shards' times.
// A path's weight: with a times file (main's, from `measure`), its lint time less the fastest path's (the start every
// oxlint run pays once, whatever it lints), and the median for a path not measured; without one, its TypeScript files
// and a start per path.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

// The longest a shard's items can take on `workers` workers that each take the next item when free, in whatever order
// they run (the browser suite runs in its projects' order, not by length): their share of the total plus most of the
// longest, which may start last (Graham's bound). On one worker, their total.
export const wallBound = (sum: number, longest: number, workers: number) =>
  sum / workers + (longest * (workers - 1)) / workers;

// Shards of `items`, by `weight` (undefined: not known, weighed as the known ones' median, or `guess` if none is), each
// item to the shard whose wall bound it raises the least (on one worker: the shard with the least so far).
export function byWeight(
  items: string[],
  weight: (item: string) => number | undefined,
  n: number,
  guess = 1,
  workers = 1,
): string[][] {
  const known = items
    .map(weight)
    .filter((w) => w !== undefined)
    .toSorted((a, b) => a - b);
  const median = known[Math.floor(known.length / 2)] ?? guess;
  const weighed = items.map((item) => ({ item, w: weight(item) ?? median }));
  weighed.sort((a, b) => b.w - a.w || a.item.localeCompare(b.item));
  const shards = Array.from({ length: n }, () => ({ w: 0, longest: 0, items: [] as string[] }));
  const after = (s: (typeof shards)[number], w: number) => wallBound(s.w + w, Math.max(s.longest, w), workers);
  for (const { item, w } of weighed) {
    const best = shards.reduce((a, b) => {
      const by = after(b, w) - after(a, w);
      return by < 0 || (by === 0 && b.w < a.w) ? b : a;
    });
    best.w += w;
    best.longest = Math.max(best.longest, w);
    best.items.push(item);
  }
  return shards.map((s) => s.items);
}

export interface Times {
  version: 1;
  ms: Record<string, number>; // a path (no trailing slash) -> its lint's own time
}

const bare = (path: string) => path.replace(/\/+$/, '');

// The lint weights from main's measured times: each path's time less the fastest's.
export function lintWeights(times: Times): (path: string) => number | undefined {
  const start = Math.min(...Object.values(times.ms));
  return (path) => {
    const ms = times.ms[bare(path)];
    return ms === undefined ? undefined : Math.max(ms - start, 1);
  };
}

// A piece not measured yet weighs its share, by files, of the nearest folder up that was (times measured before the
// folder was dealt in pieces).
export function inheritedWeight(
  weight: (unit: string) => number | undefined,
  files: (path: string) => number,
): (unit: string) => number | undefined {
  return (unit) => {
    const own = weight(unit);
    if (own !== undefined) return own;
    const mine = pathsOf(unit).reduce((sum, path) => sum + files(path), 0);
    for (let up = dirname(unit.replace(/\/\*\.ts(?::\d+)?$/, '/x')); up !== '.' && up !== '/'; up = dirname(up)) {
      const above = weight(up);
      if (above !== undefined) return (above * mine) / Math.max(files(up), 1);
    }
    return undefined;
  };
}

function tsFiles(path: string): number {
  if (!statSync(path).isDirectory()) return /\.tsx?$/.test(path) ? 1 : 0;
  return readdirSync(path, { withFileTypes: true })
    .filter((e) => e.name !== 'node_modules')
    .reduce((sum, e) => sum + tsFiles(join(path, e.name)), 0);
}

const LOOSE_CHUNK = 12;

// The loose TypeScript files of a folder, as units named `<dir>/*.ts` (or `<dir>/*.ts:2`, ... when there are many).
function looseUnits(dir: string, loose: string[]): string[] {
  const chunks = Math.ceil(loose.length / LOOSE_CHUNK);
  return Array.from({ length: chunks }, (_, i) => `${dir}/*.ts${i === 0 ? '' : `:${i + 1}`}`);
}

// A folder over `max` TypeScript files is dealt in pieces: each of its folders (split again the same way) and its own
// files in chunks, as one oxlint run over a piece costs less than over the whole (type information is per file).
export function unitsOf(path: string, max: number): string[] {
  const dir = bare(path);
  if (!statSync(dir).isDirectory() || tsFiles(dir) <= max) return [dir];
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.name !== 'node_modules')
    .toSorted((a, b) => a.name.localeCompare(b.name));
  const loose = entries.filter((e) => e.isFile() && /\.tsx?$/.test(e.name));
  const folders = entries.filter((e) => e.isDirectory() && tsFiles(join(dir, e.name)) > 0);
  return [
    ...folders.flatMap((e) => unitsOf(join(dir, e.name), max)),
    ...looseUnits(
      dir,
      loose.map((e) => e.name),
    ),
  ];
}

// The paths oxlint is given for a unit.
export function pathsOf(unit: string): string[] {
  const m = /^(.*)\/\*\.ts(?::(\d+))?$/.exec(unit);
  if (!m) return [unit];
  const loose = readdirSync(m[1] ?? '', { withFileTypes: true })
    .filter((e) => e.isFile() && /\.tsx?$/.test(e.name))
    .map((e) => `${m[1]}/${e.name}`)
    .toSorted();
  const at = (Number(m[2] ?? 1) - 1) * LOOSE_CHUNK;
  return loose.slice(at, at + LOOSE_CHUNK);
}

// oxlint's own time, from its "Finished in 3.3s" or "Finished in 894ms" line.
export function finishedIn(output: string): number | undefined {
  const m = /Finished in ([\d.]+)(ms|s)\b/.exec(output);
  if (!m) return undefined;
  return Math.round(Number(m[1]) * (m[2] === 's' ? 1000 : 1));
}

function measure(units: string[], config: string[]): Times {
  const ms: Record<string, number> = {};
  for (const unit of units) {
    const ran = Bun.spawnSync(
      [
        'bun',
        './node_modules/.bin/oxlint',
        ...config,
        '--disable-nested-config',
        '--type-aware',
        '--format=default',
        ...pathsOf(unit),
      ],
      { stderr: 'pipe' },
    );
    const took = finishedIn(`${ran.stdout.toString()}\n${ran.stderr.toString()}`);
    if (took === undefined) throw new Error(`oxlint on ${unit} said no time:\n${ran.stderr.toString()}`);
    ms[unit] = took;
  }
  return { version: 1, ms };
}

// each path also pays the start of its own program, about what seven files cost
const PATH_START = 7;
const unitFiles = (unit: string) => pathsOf(unit).reduce((sum, path) => sum + tsFiles(path) + PATH_START, 0);

// --split <n>: folders over n TypeScript files are dealt in pieces (see unitsOf).
function split(args: string[]): { max: number; rest: string[] } {
  const at = args.indexOf('--split');
  if (at < 0) return { max: Infinity, rest: args };
  return { max: Number(args[at + 1]), rest: args.filter((_, i) => i !== at && i !== at + 1) };
}

// A flag with a value, and the arguments without it.
function option(args: string[], name: string): { value: string | undefined; rest: string[] } {
  const at = args.indexOf(name);
  if (at < 0) return { value: undefined, rest: args };
  return { value: args[at + 1], rest: args.filter((_, i) => i !== at && i !== at + 1) };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === 'measure') {
    const { max, rest } = split(args.slice(1));
    const { value: config, rest: more } = option(rest, '--config');
    const asUnits = more.includes('--units');
    const paths = more.filter((a) => a !== '--units');
    const units = asUnits ? paths : paths.flatMap((path) => unitsOf(path, max));
    console.log(JSON.stringify(measure(units, config ? ['-c', config] : []), null, 1));
  } else {
    const [n = '1', me = '1', ...more] = args;
    const { max, rest: unsplit } = split(more);
    const { value: file = '', rest: others } = option(unsplit, '--times');
    const asUnits = others.includes('--units');
    const paths = others.filter((a) => a !== '--units');
    const times = file && existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Times) : undefined;
    const weight = times && Object.keys(times.ms).length ? inheritedWeight(lintWeights(times), tsFiles) : unitFiles;
    const units = paths.flatMap((path) => unitsOf(path, max));
    for (const unit of byWeight(units, weight, Number(n))[Number(me) - 1] ?? [])
      for (const p of asUnits ? [unit] : pathsOf(unit)) console.log(p);
  }
}
