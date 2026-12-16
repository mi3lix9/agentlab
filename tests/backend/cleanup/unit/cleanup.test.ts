// The janitor's sweeps beyond the agents' folders, all against fakes: processes from a made-up /proc, Docker from
// scripted answers (nothing real is stopped or removed), and the run history the hub's Cleanup page reads.
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CleanupItem } from '@agentlab/core/host';
import { diskOf, type Disk } from '@agentlab/core/storage';
import { DAY_MS, HOUR_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { CleanupLeftoversService } from '#backend/src/features/cleanup/leftovers.service.ts';
import { CleanupLogService } from '#backend/src/features/cleanup/log.service.ts';
import { CleanupProcsService } from '#backend/src/features/cleanup/procs.service.ts';
import { CleanupScanService } from '#backend/src/features/cleanup/scan.service.ts';
import { CleanupService } from '#backend/src/features/cleanup/service.ts';
import { CleanupWalkService } from '#backend/src/features/cleanup/walk.service.ts';
import { worktreeItems } from '#backend/src/features/cleanup/utils/janitor.ts';
import { epochMs } from '#backend/src/features/cleanup/utils/leftovers.ts';
import { RUNS_KEPT } from '#backend/src/features/cleanup/utils/log.ts';
import { kindOf } from '#backend/src/features/cleanup/utils/procs.ts';
import {
  accountsAnswer,
  fakeHost,
  NO_SCRATCH,
  worktreesAnswer,
  write,
  type Fake,
} from '#tests/backend/support/host/helpers.ts';

const NOW = 1_800_000_000_000; // epoch ms
const BOOT = NOW - 10 * DAY_MS;
const H = HOUR_MS;

interface FakeProc {
  pid: number;
  inner: number;
  parent: number;
  argv: string[];
  age?: number; // ms
  state?: string;
  uid?: number;
  cwd?: string;
  ns?: string;
}

// A /proc with the processes given (`age` before NOW), every one in the container's pid namespace unless `ns` says.
function fakeProc(procs: FakeProc[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'proc-'));
  writeFileSync(join(dir, 'stat'), `cpu 1 2 3\nbtime ${BOOT / SECOND_MS}\n`); // /proc counts seconds and jiffies
  for (const p of procs) {
    const d = join(dir, String(p.pid));
    mkdirSync(join(d, 'ns'), { recursive: true });
    symlinkSync(p.ns ?? 'pid:[4026532001]', join(d, 'ns', 'pid'));
    symlinkSync(p.cwd ?? '/home/agent', join(d, 'cwd'));
    const start = Math.round(((NOW - (p.age ?? 3 * H) - BOOT) / SECOND_MS) * 100);
    const rest = Array.from({ length: 30 }, (_, i) => (i === 17 ? start : 0)).join(' ');
    writeFileSync(join(d, 'stat'), `${p.pid} (${p.argv[0] ?? ''}) ${p.state ?? 'S'} ${p.parent} ${rest}`);
    writeFileSync(join(d, 'status'), `Name:\tx\nUid:\t${p.uid ?? 1000}\t1000\nNSpid:\t${p.pid}\t${p.inner}\n`);
    writeFileSync(join(d, 'cmdline'), `${p.argv.join('\0')}\0`);
  }
  return dir;
}

const INIT = 500; // the container's init, as the host numbers it
const BASE: FakeProc[] = [
  { pid: INIT, inner: 1, parent: 400, argv: ['/usr/bin/python3', '/usr/bin/supervisord'] },
  { pid: 501, inner: 7, parent: INIT, argv: ['t3', 'serve'] },
  { pid: 502, inner: 8, parent: 501, argv: ['claude'] }, // a live session's
  { pid: 503, inner: 9, parent: 502, argv: ['bun', 'test'], age: 5 * H }, // under a live session
];

// Answers docker as an agent with supervisord's programs `own`, T3's worktrees `trees` and whether a chat runs.
function agentAnswers(fake: Fake, trees: Record<string, number | null> | null, busy = false, own = '1\n7'): void {
  fake.answer = (cmd) => {
    const line = cmd.join(' ');
    if (line.startsWith('docker inspect -f {{.State.Pid}}')) return { code: 0, out: String(INIT) };
    if (line.includes('supervisorctl')) return { code: 0, out: own };
    if (line.endsWith('/api/t3/worktrees')) return trees ? worktreesAnswer(trees) : { code: 7, out: 'refused' };
    if (line.endsWith('/api/t3/busy')) return accountsAnswer({ busy });
    return { code: 0, out: '' };
  };
}

// A process sent SIGTERM leaves the made-up /proc, unless it is one of `ignores`.
async function sweep(
  fake: Fake,
  proc: string,
  dry = false,
  ignores: number[] = [],
): Promise<[CleanupItem[], number[]]> {
  const killed: number[] = [];
  const items = await Effect.runPromise(
    CleanupProcsService.make(fake.host).sweep('sara', 'cid', dry, {
      chats: CleanupScanService.make(fake.host).chatsDone('sara', 'cid'),
      proc,
      now: NOW,
      kill: (pid) => {
        killed.push(pid);
        if (!ignores.includes(pid)) rmSync(join(proc, String(pid)), { recursive: true });
      },
      waitMs: 50,
    }),
  );
  return [items, killed];
}

const brief = (items: CleanupItem[]): string[][] => items.map((i) => [i.name, i.outcome]);

describe('processes in an agent', () => {
  test('kinds: test runs, headless browsers, node and bun; nothing else', () => {
    expect(kindOf(['bun', 'test', 'apps/host'])).toBe('bun test');
    expect(kindOf(['/usr/bin/node', '/w/node_modules/.bin/vitest', 'run'])).toBe('test run');
    expect(kindOf(['/opt/chrome/chrome', '--headless=new', '--remote-debugging-port=0'])).toBe('headless browser');
    expect(kindOf(['/opt/chrome/chrome', '--user-data-dir=/x'])).toBeUndefined(); // the browser people watch
    expect(kindOf(['node', 'server.js'])).toBe('node');
    expect(kindOf(['python3', 'x.py'])).toBeUndefined();
  });

  test("only the container's own processes are read", async () => {
    const proc = fakeProc([
      ...BASE,
      { pid: 900, inner: 900, parent: 1, argv: ['bun', 'test'], ns: 'pid:[4026531836]' },
    ]);
    const read = await Effect.runPromise(CleanupProcsService.make(fakeHost().host).readProcs(INIT, proc));
    expect(read.map((p) => p.pid).toSorted((a, b) => a - b)).toEqual([500, 501, 502, 503]);
  });

  test("an old orphaned test run goes with what it started; live sessions' processes never do", async () => {
    const fake = fakeHost();
    agentAnswers(fake, {});
    const proc = fakeProc([
      ...BASE,
      { pid: 600, inner: 20, parent: INIT, argv: ['bun', 'test'], age: 5 * H },
      { pid: 601, inner: 21, parent: 600, argv: ['bun', 'worker'], age: 5 * H },
      { pid: 602, inner: 22, parent: 601, argv: ['node'], state: 'Z' },
    ]);
    const [items, killed] = await sweep(fake, proc);
    expect(killed.toSorted((a, b) => a - b)).toEqual([600, 601, 602]);
    expect(brief(items)).toEqual([
      ['bun test', 'cleaned'],
      ['1 zombie process', 'cleaned'],
    ]);
    expect(items[0]?.why).toBe('orphaned, its session gone; running 5 h, with 2 processes it started');
  });

  test('an orphan /proc still shows after SIGTERM is not called cleaned, nor its zombies', async () => {
    const fake = fakeHost();
    agentAnswers(fake, {});
    const proc = fakeProc([
      ...BASE,
      { pid: 600, inner: 20, parent: INIT, argv: ['bun', 'test'], age: 5 * H },
      { pid: 601, inner: 21, parent: 600, argv: ['node'], state: 'Z' },
    ]);
    const [items, killed] = await sweep(fake, proc, false, [600]);
    expect(killed.toSorted((a, b) => a - b)).toEqual([600, 601]);
    expect(items.map((i) => [i.name, i.outcome, i.why])).toEqual([
      ['bun test', 'failed', 'orphaned 5 h; sent SIGTERM, still running after 0.05 s'],
      ['1 zombie process', 'skipped', "their parent is still running and hasn't collected them"],
    ]);
  });

  test('a dry run says the same and stops nothing', async () => {
    const fake = fakeHost();
    agentAnswers(fake, {});
    const proc = fakeProc([...BASE, { pid: 600, inner: 20, parent: INIT, argv: ['bun', 'test'], age: 5 * H }]);
    const [items, killed] = await sweep(fake, proc, true);
    expect(killed).toEqual([]);
    expect(brief(items)).toEqual([['bun test', 'cleaned']]);
  });

  test('young orphans, unknown programs, root and live chats keep their processes', async () => {
    const fake = fakeHost();
    agentAnswers(fake, { '/workspace/worktrees/app/live': null, '/workspace/worktrees/app/just': NOW - H });
    const proc = fakeProc([
      ...BASE,
      { pid: 600, inner: 20, parent: INIT, argv: ['node', 'x.js'], age: 30 * 60 },
      { pid: 601, inner: 21, parent: INIT, argv: ['python3', 'serve.py'] },
      { pid: 602, inner: 22, parent: INIT, argv: ['node'], uid: 0 },
      { pid: 603, inner: 23, parent: INIT, argv: ['bun', 'test'], cwd: '/workspace/worktrees/app/live/pkg' },
      { pid: 604, inner: 24, parent: INIT, argv: ['bun', 'test'], cwd: '/workspace/worktrees/app/just' },
    ]);
    const [items, killed] = await sweep(fake, proc);
    expect(killed).toEqual([]);
    expect(items.map((i) => [i.name, i.outcome, i.why])).toEqual([
      ['node', 'skipped', 'orphaned, but started 1 h ago; stopped after 2 h'],
      ['python3', 'skipped', 'not a test run, headless browser, node or bun'],
      ['node', 'skipped', 'runs as root in the agent'],
      ['bun test', 'skipped', "its folder is a live chat's worktree"],
      ['bun test', 'skipped', 'its chat finished 1 h ago'],
    ]);
  });

  test("outside a finished chat's worktree, a running chat or a silent T3 keeps it", async () => {
    const orphan = { pid: 600, inner: 20, parent: INIT, argv: ['node', 'dev.js'], cwd: '/workspace/app' };
    const fake = fakeHost();
    agentAnswers(fake, {}, true);
    const [busy] = await sweep(fake, fakeProc([...BASE, orphan]));
    expect(busy.map((i) => i.why)).toEqual(["a chat is running and this isn't in a finished chat's worktree"]);
    agentAnswers(fake, null);
    const [silent, killed] = await sweep(fake, fakeProc([...BASE, orphan]));
    expect(silent.map((i) => i.why)).toEqual(["the agent's T3 didn't answer, so a live chat can't be ruled out"]);
    expect(killed).toEqual([]);
  });

  test("without supervisord's word nothing is stopped; zombies of live parents are only reported", async () => {
    const fake = fakeHost();
    agentAnswers(fake, {}, false, '');
    const orphan = { pid: 600, inner: 20, parent: INIT, argv: ['bun', 'test'] };
    const [items, killed] = await sweep(fake, fakeProc([...BASE, orphan]));
    expect(killed).toEqual([]);
    expect(brief(items)).toEqual([['processes', 'skipped']]);
    agentAnswers(fake, {});
    const zombies = [
      { pid: 610, inner: 30, parent: 502, argv: ['node'], state: 'Z' },
      { pid: 611, inner: 31, parent: 502, argv: ['node'], state: 'Z' },
      { pid: 612, inner: 32, parent: INIT, argv: ['sh'], state: 'Z' },
    ];
    const [found] = await sweep(fake, fakeProc([...BASE, ...zombies]));
    expect(found.map((i) => [i.kind, i.name, i.outcome])).toEqual([
      ['zombie', '1 zombie process', 'skipped'],
      ['zombie', '2 zombie processes', 'skipped'],
    ]);
  });
});

const ps = (rows: Record<string, string>[]): string => rows.map((r) => JSON.stringify(r)).join('\n');
const iso = (ms: number): string => new Date(ms).toISOString();

describe("agentlab's leftovers on the host", () => {
  test("Docker's times read as epoch ms", () => {
    expect(epochMs('2026-12-01T10:00:00.123456789Z')).toBe(Date.parse('2026-12-01T10:00:00.123Z'));
    expect(epochMs('2026-12-01 10:00:00 +0000 UTC')).toBe(Date.parse('2026-12-01T10:00:00Z'));
    expect(epochMs('0001-01-01T00:00:00Z')).toBe(0);
  });

  test("finished checks and replaced or orphaned stack containers go; the cluster's own and others' stay", async () => {
    const fake = fakeHost();
    write(join(fake.host.paths.compose, 'agentlab-core', 'docker-compose.yml'), 'services: {}\n');
    const finished: Record<string, number> = {
      c1: NOW - 8 * H,
      c2: NOW - H,
      c3: NOW - 2 * DAY_MS,
      c4: NOW - 2 * DAY_MS,
      c5: NOW - 2 * DAY_MS,
      c7: NOW - 2 * DAY_MS,
    };
    fake.answer = (cmd) => {
      if (cmd[1] === 'ps') {
        return {
          code: 0,
          out: ps([
            { ID: 'c1', Names: 'agentlab-hub-test-3', State: 'created', Labels: 'agentlab.check=1' },
            { ID: 'c2', Names: 'busy_snyder', State: 'exited', Labels: 'agentlab.check=1' },
            { ID: 'c8', Names: 'agentlab-hub-test-1-0', State: 'running', Labels: 'agentlab.check=1' },
            // a hub left by an interrupted deploy, beside the running one
            {
              ID: 'c3',
              Names: '1a2b_hub',
              State: 'exited',
              Labels: 'agentlab.rendered=x,com.docker.compose.project=agentlab-core,com.docker.compose.service=hub',
            },
            {
              ID: 'c9',
              Names: 'hub',
              State: 'running',
              Labels: 'agentlab.rendered=y,com.docker.compose.project=agentlab-core,com.docker.compose.service=hub',
            },
            {
              ID: 'c4',
              Names: 'gate',
              State: 'exited',
              Labels: 'agentlab.rendered=y,com.docker.compose.project=agentlab-core,com.docker.compose.service=gate',
            },
            {
              ID: 'c5',
              Names: 'agent-gone',
              State: 'exited',
              Labels:
                'agentlab.rendered=y,com.docker.compose.project=agentlab-agent-gone,com.docker.compose.service=agent',
            },
            { ID: 'c6', Names: 'jellyfin', State: 'exited', Labels: 'com.docker.compose.project=media' },
            { ID: 'c7', Names: 'coolify-db', State: 'exited', Labels: 'coolify.managed=true' },
          ]),
        };
      }
      if (cmd[1] === 'inspect') {
        return {
          code: 0,
          out: cmd
            .slice(4)
            .map((id) => `${id} ${iso(finished[id] ?? 0)} ${iso(NOW - (id === 'c8' ? H : 9 * DAY_MS))}`)
            .join('\n'),
        };
      }
      return { code: 0, out: '' };
    };
    const items = await Effect.runPromise(CleanupLeftoversService.make(fake.host).containers(false, NOW));
    expect(items.map((i) => [i.name, i.outcome])).toEqual([
      ['agentlab-hub-test-3', 'cleaned'],
      ['busy_snyder', 'skipped'],
      ['1a2b_hub', 'cleaned'],
      ['gate', 'skipped'],
      ['agent-gone', 'cleaned'],
      ['agentlab-hub-test-1-0', 'skipped'],
    ]);
    const removed = fake.calls.filter((c) => c.cmd[1] === 'rm').map((c) => c.cmd.at(-1));
    expect(removed).toEqual(['c1', 'c3', 'c5']);
    expect(fake.calls.find((c) => c.cmd[1] === 'inspect')?.cmd.slice(4)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c8']);
  });

  test('a running check goes once it is older than a check can last; a younger one and any unlabelled container stay', async () => {
    const fake = fakeHost();
    const created: Record<string, number> = { r1: NOW - 2 * H, r2: NOW - 16 * H, r3: NOW - 16 * H };
    fake.answer = (cmd) => {
      if (cmd[1] === 'ps') {
        return {
          code: 0,
          out: ps([
            { ID: 'r1', Names: 'agentlab-check-tests-1-1', State: 'running', Labels: 'agentlab.check=1' },
            { ID: 'r2', Names: 'agentlab-check-tests-2-2', State: 'running', Labels: 'agentlab.check=1' },
            { ID: 'r3', Names: 'valkey', State: 'running', Labels: '' },
          ]),
        };
      }
      if (cmd[1] === 'inspect') {
        const zero = '0001-01-01T00:00:00Z';
        return {
          code: 0,
          out: cmd
            .slice(4)
            .map((id) => `${id} ${zero} ${iso(created[id] ?? 0)}`)
            .join('\n'),
        };
      }
      return { code: 0, out: '' };
    };
    const items = await Effect.runPromise(CleanupLeftoversService.make(fake.host).containers(false, NOW, () => true));
    expect(items.map((i) => [i.name, i.outcome])).toEqual([
      ['agentlab-check-tests-1-1', 'skipped'],
      ['agentlab-check-tests-2-2', 'cleaned'],
    ]);
    expect(fake.calls.filter((c) => c.cmd[1] === 'rm').map((c) => c.cmd)).toEqual([['docker', 'rm', '-f', '-v', 'r2']]);
    expect(fake.calls.find((c) => c.cmd[1] === 'inspect')?.cmd.slice(4)).toEqual(['r1', 'r2']);
  });

  test("a test run's containers go after 3 hours once the pid in its name is gone, labelled or not; a live run's stays", async () => {
    const fake = fakeHost();
    const created: Record<string, number> = { t1: NOW - 2 * H, t2: NOW - 4 * H, t3: NOW - 4 * H, t4: NOW - 4 * H };
    fake.answer = (cmd) => {
      if (cmd[1] === 'ps') {
        return {
          code: 0,
          out: ps([
            { ID: 't1', Names: 'agentlab-check-tests-10-1', State: 'running', Labels: 'agentlab.check=1' },
            { ID: 't2', Names: 'agentlab-check-tests-10-2', State: 'running', Labels: '' },
            { ID: 't3', Names: 'agentlab-check-tests-20-1', State: 'running', Labels: 'agentlab.check=1' },
            { ID: 't4', Names: 'agentlab-check-tests-10-1-bun', State: 'running', Labels: 'agentlab.check=1' },
            { ID: 't5', Names: 'agentlab-check-tests', State: 'running', Labels: '' },
          ]),
        };
      }
      if (cmd[1] === 'inspect') {
        const zero = '0001-01-01T00:00:00Z';
        return {
          code: 0,
          out: cmd
            .slice(4)
            .map((id) => `${id} ${zero} ${iso(created[id] ?? 0)}`)
            .join('\n'),
        };
      }
      return { code: 0, out: '' };
    };
    const alive = (pid: number): boolean => pid === 20;
    const items = await Effect.runPromise(CleanupLeftoversService.make(fake.host).containers(false, NOW, alive));
    expect(items.map((i) => [i.name, i.outcome, i.why])).toEqual([
      ['agentlab-check-tests-10-1', 'skipped', "a check's, running; made 2 h ago"],
      ['agentlab-check-tests-10-2', 'cleaned', "a test run's container, its run (pid 10) is gone; made 4 h ago"],
      ['agentlab-check-tests-20-1', 'skipped', "a check's, running; made 4 h ago"],
      ['agentlab-check-tests-10-1-bun', 'cleaned', "a test run's container, its run (pid 10) is gone; made 4 h ago"],
    ]);
    expect(fake.calls.filter((c) => c.cmd[1] === 'rm').map((c) => c.cmd.at(-1))).toEqual(['t2', 't4']);
  });

  test('a dry run removes nothing, and a refusal is reported as failed', async () => {
    const fake = fakeHost();
    fake.answer = (cmd) => {
      if (cmd[1] === 'ps')
        return { code: 0, out: ps([{ ID: 'c1', Names: 'old', State: 'exited', Labels: 'agentlab.check=1' }]) };
      if (cmd[1] === 'inspect') return { code: 0, out: `c1 ${iso(NOW - DAY_MS)} ${iso(NOW - DAY_MS)}` };
      return { code: 1, out: 'Error: conflict: in use' };
    };
    const leftovers = CleanupLeftoversService.make(fake.host);
    expect((await Effect.runPromise(leftovers.containers(true, NOW))).map((i) => i.outcome)).toEqual(['cleaned']);
    expect(fake.calls.some((c) => c.cmd[1] === 'rm')).toBe(false);
    const [failed] = await Effect.runPromise(leftovers.containers(false, NOW));
    expect([failed?.outcome, failed?.why]).toEqual(['failed', 'Error: conflict: in use']);
  });

  test("networks of agents no longer in the cluster go once nothing uses them; the cluster's stay", async () => {
    const fake = fakeHost();
    const label = `io.agentlab.cluster=${fake.cfg.name}`;
    const made = '2026-01-01 10:00:00 +0000 UTC';
    fake.answer = (cmd) => {
      if (cmd[2] === 'ls') {
        return {
          code: 0,
          out: ps([
            { Name: 'agentlab-sara', Labels: label, CreatedAt: made },
            { Name: 'agentlab-edge', Labels: label, CreatedAt: made },
            { Name: 'agentlab-gone', Labels: label, CreatedAt: made },
            { Name: 'agentlab-busy', Labels: label, CreatedAt: made },
            { Name: 'agentlab-other', Labels: 'io.agentlab.cluster=another', CreatedAt: made },
            { Name: 'media_default', Labels: 'com.docker.compose.project=media', CreatedAt: made },
          ]),
        };
      }
      if (cmd[2] === 'inspect') {
        return {
          code: 0,
          out: cmd
            .slice(5)
            .map((n) => `${n} ${n === 'agentlab-busy' ? 1 : 0}`)
            .join('\n'),
        };
      }
      return { code: 0, out: '' };
    };
    const items = await Effect.runPromise(CleanupLeftoversService.make(fake.host).networks(false, NOW));
    expect(items.map((i) => [i.name, i.outcome])).toEqual([
      ['agentlab-gone', 'cleaned'],
      ['agentlab-busy', 'skipped'],
    ]);
    // one inspect for every network
    expect(fake.calls.filter((c) => c.cmd[2] === 'inspect').map((c) => c.cmd.slice(5))).toEqual([
      ['agentlab-gone', 'agentlab-busy'],
    ]);
    expect(fake.calls.filter((c) => c.cmd[2] === 'rm').map((c) => c.cmd.at(-1))).toEqual(['agentlab-gone']);
  });

  test("only agentlab's unused volumes go, once a check can no longer be about to use them", async () => {
    const fake = fakeHost();
    fake.answer = (cmd) => {
      if (cmd[2] === 'ls') {
        return {
          code: 0,
          out: ps([
            { Name: 'agentlab-check-tests-12-345', Labels: '' },
            { Name: 'fresh', Labels: 'agentlab.check=1' },
            { Name: 'agentlab-hub-web-modules', Labels: '' },
            { Name: 'jellyfin-config', Labels: '' },
          ]),
        };
      }
      if (cmd[2] === 'inspect') {
        const made = [`agentlab-check-tests-12-345 ${iso(NOW - DAY_MS)}`, `fresh ${iso(NOW - H)}`];
        return { code: 0, out: [...made, `agentlab-hub-web-modules ${iso(NOW - 7 * DAY_MS)}`].join('\n') };
      }
      return { code: 0, out: '' };
    };
    const items = await Effect.runPromise(CleanupLeftoversService.make(fake.host).volumes(false, NOW));
    expect(items.map((i) => [i.name, i.outcome])).toEqual([
      ['agentlab-check-tests-12-345', 'cleaned'],
      ['fresh', 'skipped'],
      ['agentlab-hub-web-modules', 'cleaned'],
    ]);
    expect(fake.calls.filter((c) => c.cmd[2] === 'rm').map((c) => c.cmd.at(-1))).toEqual([
      'agentlab-check-tests-12-345',
      'agentlab-hub-web-modules',
    ]);
  });

  test("agentlab's unused images go and the build cache is pruned to its cap; others' images stay", async () => {
    const fake = fakeHost();
    const img = (Repository: string, Tag: string, ID: string, Containers = '0') => ({
      ID,
      Repository,
      Tag,
      Size: '1GB',
      SharedSize: '0B',
      UniqueSize: '1GB',
      Containers,
    });
    const df = {
      Images: [
        img('agentlab/hub', 'latest', 'sha256:hub', '1'),
        img('agentlab/agent', 'previous', 'sha256:prev'),
        img('agentlab/hub', 'test-1', 'sha256:test'),
        img('<none>', '<none>', 'sha256:old'),
        img('jellyfin/jellyfin', 'latest', 'sha256:jelly'),
      ],
      Volumes: [],
      BuildCache: [{ Size: '9GB', InUse: 'false' }],
    };
    fake.answer = (cmd) => {
      if (cmd[1] === 'system') return { code: 0, out: JSON.stringify(df) };
      if (cmd[1] === 'images') return { code: 0, out: cmd.includes('label=agentlab.source') ? 'sha256:old\n' : '' };
      if (cmd[1] === 'builder') return { code: 0, out: 'Total:\t4.9GB' };
      return { code: 0, out: '' };
    };
    const leftovers = CleanupLeftoversService.make(fake.host);
    const dry = await Effect.runPromise(leftovers.images(true));
    expect(dry.map((i) => [i.name, i.outcome])).toEqual([
      ['agentlab/hub:test-1', 'cleaned'],
      ['sha256:old', 'cleaned'],
      ['build cache', 'cleaned'],
    ]);
    expect(fake.calls.filter((c) => ['rmi', 'builder'].includes(c.cmd[1] ?? ''))).toEqual([]);
    const items = await Effect.runPromise(leftovers.images(false));
    expect(fake.calls.filter((c) => ['rmi', 'builder'].includes(c.cmd[1] ?? '')).map((c) => c.cmd.slice(1, 4))).toEqual(
      [
        ['rmi', 'agentlab/hub:test-1'],
        ['rmi', 'sha256:old'],
        ['builder', 'prune', '-f'],
      ],
    );
    expect(items.at(-1)?.bytes).toBe(4.9e9);
  });

  test("agentctl's old temporary folders go; fresh ones, mounted ones and others' stay", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tmp-'));
    const now = Date.now();
    const old = (rel: string): void => {
      write(join(dir, rel), 'x'.repeat(5000));
      const t = (now - 3 * DAY_MS) / SECOND_MS; // utimes takes seconds
      utimesSync(join(dir, rel), t, t);
      utimesSync(join(dir, rel, '..'), t, t);
    };
    old('agentlab-merge-a1/file');
    old('agentlab-peek-sara-b2/file');
    old('other-thing/file');
    write(join(dir, 'agentlab-template-c3/file'), 'new');
    const mounts = join(dir, 'mounts');
    writeFileSync(mounts, `/dev/loop1 ${join(dir, 'agentlab-peek-sara-b2')} ext4 ro 0 0\n`);
    const items = await Effect.runPromise(CleanupLeftoversService.make(fakeHost().host).temps(false, now, dir, mounts));
    expect(items.map((i) => [i.name, i.outcome])).toEqual([
      ['agentlab-merge-a1', 'cleaned'],
      ['agentlab-peek-sara-b2', 'skipped'],
      ['agentlab-template-c3', 'skipped'],
    ]);
    expect(items[0]?.bytes).toBeGreaterThan(0);
    expect(existsSync(join(dir, 'agentlab-merge-a1'))).toBe(false);
    expect(existsSync(join(dir, 'other-thing'))).toBe(true);
  });

  test('old hub-test and release-run folders go, but not while a process works in one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tmp-'));
    const now = Date.now();
    for (const rel of ['hub-test-a1', 'hub-test-live', 'agentlab-release-run-9', 'hub-testing-x']) {
      write(join(dir, rel, 'file'), 'x'.repeat(5000));
      const t = (now - 3 * DAY_MS) / SECOND_MS;
      utimesSync(join(dir, rel), t, t);
      utimesSync(join(dir, rel, 'file'), t, t);
    }
    const live = [join(dir, 'hub-test-live', 'sub'), '/somewhere/else'];
    const items = await Effect.runPromise(
      CleanupLeftoversService.make(fakeHost().host).temps(false, now, dir, join(dir, 'no-mounts'), live),
    );
    expect(items.map((i) => [i.name, i.outcome, i.why.replace(/ \d+ d.*/, '')])).toEqual([
      ['agentlab-release-run-9', 'cleaned', "agentctl's, untouched"],
      ['hub-test-a1', 'cleaned', "agentctl's, untouched"],
      ['hub-test-live', 'skipped', 'a process is running in it'],
    ]);
    expect(existsSync(join(dir, 'hub-test-a1'))).toBe(false);
    expect(existsSync(join(dir, 'hub-test-live'))).toBe(true);
    expect(existsSync(join(dir, 'hub-testing-x'))).toBe(true); // not a prefix of its own
    rmSync(dir, { recursive: true, force: true });
  });

  describe('Docker, while the disk is above its warning level', () => {
    const level = (pct: number): Disk => diskOf(100e9, 100e9 - pct * 1e9);
    const pruned = (fake: Fake): string[][] =>
      fake.calls
        .filter((c) => c.cmd[1] === 'builder' || c.cmd[1] === 'buildx' || c.cmd[1] === 'image')
        .map((c) => c.cmd.slice(1));

    test('build cache and untagged images unused for a day are pruned, and the sizes reported', async () => {
      const fake = fakeHost();
      fake.answer = (cmd) => {
        if (cmd[1] === 'builder') return { code: 0, out: 'Total:\t3.2GB' };
        if (cmd[1] === 'buildx') return { code: 1, out: 'no builder "agentlab"' }; // none on this cluster: no failure
        return { code: 0, out: 'Total reclaimed space: 1.5GB' };
      };
      const left = CleanupLeftoversService.make(fake.host, CleanupWalkService.make(), () => level(85));
      const items = await Effect.runPromise(left.dockerFull(false));
      expect(items.map((i) => [i.name, i.outcome, i.bytes])).toEqual([
        ['build cache', 'cleaned', 3.2e9],
        ['untagged images', 'cleaned', 1.5e9],
      ]);
      expect(pruned(fake)).toEqual([
        ['builder', 'prune', '-f', '--filter', 'until=24h'],
        ['buildx', 'prune', '--builder', 'agentlab', '-f', '--filter', 'until=24h'],
        ['image', 'prune', '-f', '--filter', 'until=24h'],
      ]);
    });

    test('a dry run only lists, and a disk with room is left alone', async () => {
      const fake = fakeHost();
      const full = CleanupLeftoversService.make(fake.host, CleanupWalkService.make(), () => level(85));
      expect((await Effect.runPromise(full.dockerFull(true))).map((i) => i.name)).toEqual([
        'build cache',
        'untagged images',
      ]);
      const roomy = CleanupLeftoversService.make(fake.host, CleanupWalkService.make(), () => level(60));
      expect(await Effect.runPromise(roomy.dockerFull(false))).toEqual([]);
      expect(pruned(fake)).toEqual([]);
    });
  });
});

describe('the record', () => {
  test("agent-worktree-remove's line becomes one item per worktree", () => {
    const line =
      'removed 2 worktrees: app/a app/b (3 uncommitted; saved as refs/agentlab/removed/app-b); kept: app/c (2 uncommitted; removed Dec-05 if untouched)';
    expect(worktreeItems('sara', line).map((i) => [i.name, i.outcome, i.why])).toEqual([
      ['app/a', 'cleaned', 'its chats are done'],
      ['app/b', 'cleaned', '3 uncommitted; saved as refs/agentlab/removed/app-b'],
      ['app/c', 'skipped', '2 uncommitted; removed Dec-05 if untouched'],
    ]);
    expect(worktreeItems('sara', 'would remove 0 worktrees: none')).toEqual([]);
  });

  test('real runs are kept newest first, a dry run is the preview', async () => {
    const { host } = fakeHost();
    const item: CleanupItem = { kind: 'temp', agent: '', name: 't', outcome: 'cleaned', why: '', bytes: 7 };
    const store = CleanupLogService.make(host);
    const cleanup = CleanupService.make(
      host,
      {
        tidy: () => Effect.succeed({ lines: [], freed: 0, items: [] }),
        trim: () => Effect.succeed([]),
        compact: () => Effect.succeed(''),
      },
      { pruneTrees: () => Effect.succeed([]), tidy: () => Effect.succeed([]) },
      { ...CleanupLeftoversService.make(host), all: () => Effect.succeed([item]) },
      store,
      NO_SCRATCH,
    );
    await Effect.runPromise(cleanup.run(true, 'preview'));
    expect(await Effect.runPromise(store.read)).toMatchObject({
      runs: [],
      preview: { dry: true, freed: 7, why: 'preview' },
    });
    for (let i = 0; i < RUNS_KEPT + 2; i++) await Effect.runPromise(cleanup.run(false, `run ${i}`));
    const log = await Effect.runPromise(store.read);
    expect(log.runs.length).toBe(RUNS_KEPT);
    expect(log.runs[0]).toMatchObject({
      why: `run ${RUNS_KEPT + 1}`,
      dry: false,
      items: [item],
    });
    expect(log.preview?.dry).toBe(true);
  });
});
