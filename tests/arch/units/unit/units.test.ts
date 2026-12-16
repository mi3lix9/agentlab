// Every transient unit agentlab starts sits in the agents' pool with a memory cap: an uncapped one once took 28 GB and
// froze the host. Each builder's own test checks its values; this catches a new builder without them.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..', '..', '..');

function sources(): string[] {
  const out: string[] = [];
  for (const top of ['apps', 'packages']) {
    for (const f of readdirSync(join(ROOT, top), { recursive: true, encoding: 'utf8' })) {
      if (
        f.endsWith('.ts') &&
        !f.endsWith('.test.ts') &&
        !f.split('/').some((p) => p === 'node_modules' || p === 'test')
      ) {
        out.push(join(top, f));
      }
    }
  }
  return out;
}

test('every systemd-run agentlab builds names agentlab.slice, a MemoryMax and no swap', () => {
  const builders = sources().filter((f) => readFileSync(join(ROOT, f), 'utf8').includes("'systemd-run'"));
  expect(builders.length).toBeGreaterThan(0);
  const missing = builders.filter((f) => {
    const text = readFileSync(join(ROOT, f), 'utf8');
    return !text.includes('Slice=agentlab.slice') || !text.includes('MemoryMax=') || !text.includes('MemorySwapMax=0');
  });
  expect(missing).toEqual([]);
});

test('every container the check scripts start joins the pool with a memory cap on an agentlab host', () => {
  for (const script of ['scripts/check.sh', 'apps/web/test.sh']) {
    const text = readFileSync(join(ROOT, script), 'utf8');
    const pool = /\[ -d \/sys\/fs\/cgroup\/agentlab\.slice \] &&\s+POOL=\(([^)]*)\)/.exec(text)?.[1] ?? '';
    expect(pool).toContain('--cgroup-parent=agentlab.slice');
    expect(pool).toContain('--memory ');
    expect(pool).toContain('--memory-swap ');
    const starts = text.split('\n').filter((l) => /docker (run|create)\b/.test(l) && !l.trim().startsWith('#'));
    expect(starts.length).toBeGreaterThan(0);
    expect(starts.filter((l) => !l.includes('"${POOL[@]}"'))).toEqual([]);
  }
});

const megabytes = (text: string, key: string): number => {
  const m = new RegExp(`^${key}=(\\d+)([MG])$`, 'm').exec(text);
  return m ? Number(m[1]) * (m[2] === 'G' ? 1024 : 1) : 0;
};

test('a host unit with a MemoryHigh reclaims below its MemoryMax, and the throttle has both', () => {
  const dir = join(ROOT, 'host', 'systemd');
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.service'))) {
    const text = readFileSync(join(dir, f), 'utf8');
    if (megabytes(text, 'MemoryHigh')) expect(megabytes(text, 'MemoryHigh')).toBeLessThan(megabytes(text, 'MemoryMax'));
  }
  // bun's ~75 MB plus the page cache of its writes into the agents' folders are charged to the unit: 128M was OOM-killed
  const throttle = readFileSync(join(dir, 'agentlab-throttle.service'), 'utf8');
  expect(megabytes(throttle, 'MemoryHigh')).toBeGreaterThanOrEqual(256);
  expect(megabytes(throttle, 'MemoryMax')).toBeGreaterThan(megabytes(throttle, 'MemoryHigh'));
});

test('every long-running host unit has a memory cap', () => {
  const dir = join(ROOT, 'host', 'systemd');
  const services = readdirSync(dir).filter((f) => f.endsWith('.service'));
  const daemons = services.filter((f) => /^Restart=always/m.test(readFileSync(join(dir, f), 'utf8')));
  expect(daemons).toContain('agentlab-watch.service');
  const uncapped = daemons.filter((f) => !/^MemoryMax=/m.test(readFileSync(join(dir, f), 'utf8')));
  expect(uncapped).toEqual([]);
  // systemd's default start limit would leave one down for good after a few quick failures
  const givesUp = daemons.filter((f) => !/^StartLimitIntervalSec=0$/m.test(readFileSync(join(dir, f), 'utf8')));
  expect(givesUp).toEqual([]);
});
