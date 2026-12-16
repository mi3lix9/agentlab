// Deals the browser suite's tests to shards by their measured time, longest first, each to the shard whose wall time
// it raises the least: Playwright's own --shard cuts the list into runs of neighbours, which puts the long phone walks
// together. Every listed test lands in exactly one shard. Usage:
//   bun scripts/ci/e2e-shard.ts deal <list.txt> <timings.json> <n> <me> [workers]
//                                                                          prints shard me's lines for --test-list
//   bun scripts/ci/e2e-shard.ts timings <report.json>...                  prints the reports' times as timings.json
// list.txt is `playwright test --list`'s output; timings.json maps "[project] › file › title" to milliseconds.
import { existsSync, readFileSync } from 'node:fs';
import { byWeight } from './deal.ts';

// A test's key, without its spec's folder, line and column (they move as specs are edited and moved).
export const key = (line: string) =>
  line.trim().replace(/^(\[[^\]]+\] › )(?:[^:›]*\/)?([^/:›]+?)(?::\d+:\d+)? ›/, '$1$2 ›');

// a new test weighs the median of the listed ones measured; 10 s when none is. `workers`: each shard's Playwright
// workers, which run its tests side by side, so a shard holding a long test gets less beside it.
export function deal(tests: string[], times: Record<string, number>, n: number, workers = 1): string[][] {
  const measured = Object.fromEntries(Object.entries(times).map(([test, ms]) => [key(test), ms]));
  return byWeight(tests, (t) => measured[key(t)], n, 10_000, workers);
}

interface Suite {
  title: string;
  file: string;
  specs?: { title: string; file: string; tests: { projectName: string; results: { duration: number }[] }[] }[];
  suites?: Suite[];
}

// The times in a Playwright JSON report, by key (a test's title path is its describes' titles and its own).
export function timings(report: { suites: Suite[] }): Record<string, number> {
  const out: Record<string, number> = {};
  const walk = (suite: Suite, path: string[]) => {
    for (const spec of suite.specs ?? [])
      for (const test of spec.tests) {
        const ms = test.results.reduce((sum, r) => sum + r.duration, 0);
        if (test.results.length) out[[`[${test.projectName}]`, spec.file, ...path, spec.title].join(' › ')] = ms;
      }
    for (const child of suite.suites ?? []) walk(child, [...path, child.title]);
  };
  for (const file of report.suites) walk(file, []);
  return out;
}

if (import.meta.main) {
  const [what, ...args] = process.argv.slice(2);
  if (what === 'deal') {
    const [list = '', times = '', n = '1', me = '1', workers = '1'] = args;
    const tests = readFileSync(list, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('['));
    const known = existsSync(times) ? (JSON.parse(readFileSync(times, 'utf8')) as Record<string, number>) : {};
    console.log((deal(tests, known, Number(n), Number(workers))[Number(me) - 1] ?? []).join('\n'));
  } else if (what === 'timings') {
    const merged = Object.assign(
      {},
      ...args.map((f) => timings(JSON.parse(readFileSync(f, 'utf8')) as { suites: Suite[] })),
    ) as Record<string, number>;
    console.log(JSON.stringify(merged, null, 1));
  } else {
    console.error('usage: e2e-shard.ts deal <list> <timings> <n> <me> [workers] | timings <report.json>...');
    process.exit(2);
  }
}
