import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { CleanupOrphansService } from '#backend/src/features/cleanup/orphans.service.ts';
import { idleMs, Janitor, type Proc } from '#backend/src/features/cleanup/utils/orphans.ts';

const { readProc, orphans } = CleanupOrphansService.make(() => Effect.die('no program runs here'));

let proc = '';
beforeEach(() => {
  proc = mkdtempSync(join(tmpdir(), 'proc-'));
});
afterEach(() => {
  rmSync(proc, { recursive: true, force: true });
});

// a /proc/<pid> as the kernel writes it: the command in parentheses may hold spaces and parentheses
function fake(pid: number, parent: number, cpu: [number, number], start: number, cmd: string[], comm = 'node'): void {
  const dir = join(proc, String(pid));
  mkdirSync(dir);
  const rest = ['S', parent, 0, 0, 0, 0, 0, 0, 0, 0, 0, cpu[0], cpu[1], 0, 0, 20, 0, 1, 0, start, 0, 0];
  writeFileSync(join(dir, 'stat'), `${pid} (${comm}) ${rest.join(' ')}\n`);
  writeFileSync(join(dir, 'cmdline'), cmd.length ? `${cmd.join('\0')}\0` : '');
}

test('a process is read from its stat and command line; a kernel thread is skipped', () => {
  fake(42, 1, [5, 7], 1000, ['node', 'server.js'], 'we (ird) name');
  expect(readProc('42', proc)).toEqual({ parent: 1, start: 1000, cpu: 12, cmd: 'node server.js' });
  fake(2, 0, [0, 0], 1, []);
  expect(readProc('2', proc)).toBeUndefined();
});

test('orphans are the children of init, never init itself', () => {
  fake(1, 0, [1, 1], 1, ['supervisord']);
  fake(10, 1, [0, 0], 5, ['vite', 'dev']);
  fake(11, 10, [0, 0], 6, ['esbuild']);
  mkdirSync(join(proc, 'self'));
  mkdirSync(join(proc, '12')); // gone while read
  expect([...orphans(proc).keys()]).toEqual([10]);
});

const orphan = (start: number, cpu: number, cmd = 'vite dev'): Proc => ({ parent: 1, start, cpu, cmd });

test('an orphan that used no CPU for the idle time is stopped, once', () => {
  const killed: number[] = [];
  const janitor = new Janitor(600 * SECOND_MS, (pid) => killed.push(pid));
  const keep = new Set([7]);
  expect(
    janitor.look(
      new Map([
        [10, orphan(5, 3)],
        [7, orphan(1, 1)],
      ]),
      keep,
      0,
    ),
  ).toEqual([]);
  expect(janitor.look(new Map([[10, orphan(5, 3)]]), keep, 300 * SECOND_MS)).toEqual([]);
  expect(
    janitor.look(
      new Map([
        [10, orphan(5, 3)],
        [7, orphan(1, 1)],
      ]),
      keep,
      600 * SECOND_MS,
    ),
  ).toEqual([10]);
  expect(killed).toEqual([10]); // a supervised program is never touched
  expect(janitor.look(new Map([[10, orphan(5, 3)]]), keep, 700 * SECOND_MS)).toEqual([]); // seen afresh after a stop
});

test('CPU used, or a new process under the same pid, starts the idle clock again', () => {
  const killed: number[] = [];
  const janitor = new Janitor(600 * SECOND_MS, (pid) => killed.push(pid));
  janitor.look(new Map([[10, orphan(5, 3)]]), new Set(), 0);
  janitor.look(new Map([[10, orphan(5, 4)]]), new Set(), 500 * SECOND_MS); // it worked
  expect(janitor.look(new Map([[10, orphan(5, 4)]]), new Set(), 1000 * SECOND_MS)).toEqual([]);
  janitor.look(new Map([[10, orphan(9, 4)]]), new Set(), 1100 * SECOND_MS); // pid reused
  expect(janitor.look(new Map([[10, orphan(9, 4)]]), new Set(), 1600 * SECOND_MS)).toEqual([]);
  expect(janitor.look(new Map([[10, orphan(9, 4)]]), new Set(), 1700 * SECOND_MS)).toEqual([10]);
});

test('a process gone between looks is forgotten, and one already gone at the kill is fine', () => {
  const janitor = new Janitor(60 * SECOND_MS, () => {
    throw new Error('ESRCH');
  });
  janitor.look(new Map([[10, orphan(5, 3)]]), new Set(), 0);
  janitor.look(new Map(), new Set(), 30 * SECOND_MS);
  expect(janitor.look(new Map([[10, orphan(5, 3)]]), new Set(), 70 * SECOND_MS)).toEqual([]); // forgotten: seen anew
  expect(janitor.look(new Map([[10, orphan(5, 3)]]), new Set(), 140 * SECOND_MS)).toEqual([10]);
});

test("supervisord's programs and the worker itself are kept", async () => {
  const { supervised } = CleanupOrphansService.make(() =>
    Effect.succeed({ code: 0, stdout: '101\n102\nnot running\n0\n' }),
  );
  const keep = await Effect.runPromise(supervised());
  expect(keep).toEqual(new Set([101, 102, 0, process.pid]));
});

test('the idle time comes from JANITOR_IDLE_MINUTES', () => {
  expect(idleMs({})).toBe(10 * MINUTE_MS);
  expect(idleMs({ JANITOR_IDLE_MINUTES: '3' })).toBe(3 * MINUTE_MS);
});
