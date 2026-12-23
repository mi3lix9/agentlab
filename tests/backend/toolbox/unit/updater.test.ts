import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FEEDS } from '@agentlab/platform/releases';
import { HOUR_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect, Layer } from 'effect';
import { ToolboxFailed } from '#backend/src/features/toolbox/errors.ts';
import { ToolboxExecService } from '#backend/src/features/toolbox/exec.service.ts';
import { ToolboxT3Client } from '#backend/src/features/toolbox/t3.client.ts';
import { ToolboxToolsService } from '#backend/src/features/toolbox/tools.service.ts';
import { ToolboxUpdaterService } from '#backend/src/features/toolbox/updater.service.ts';
import { SUPERVISOR, type Ran } from '#backend/src/features/toolbox/utils/exec.ts';
import { version } from '#backend/src/features/toolbox/utils/tools.ts';
import { runningT3, settingsFrom, type Settings } from '#backend/src/features/toolbox/utils/updater.ts';
import { ToolboxWaiterService } from '#backend/src/features/toolbox/waiter.service.ts';

const PS_015 = 'bash -lc exec t3 serve\n/home/agent/.t3/runtime/versions/0.1.5/t3 serve --host 0.0.0.0 --port 3773\n';

let dir = '';
let waiting = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'updater-'));
  waiting = join(dir, 'cfg', 't3-update.json');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// The agent's T3 as its Accounts app says: whether a run is going, and what a restart leaves.
class FakeT3 {
  restarts = 0;
  running: boolean;
  answers: boolean;
  unreadable: boolean;
  asked = 0;
  upAfter = 0; // the asks it takes to answer: a release that upgrades its database first
  constructor(running = false, answers = true, unreadable = false) {
    this.running = running;
    this.answers = answers;
    this.unreadable = unreadable;
  }
  layer = Layer.succeed(
    ToolboxT3Client,
    ToolboxT3Client.of({
      busy: Effect.suspend(() =>
        this.unreadable
          ? Effect.fail(new ToolboxFailed({ step: 'accounts', why: 'the Accounts app does not answer' }))
          : Effect.succeed(this.running),
      ),
      restart: Effect.sync(() => {
        this.restarts += 1;
      }),
      up: Effect.sync(() => {
        this.asked += 1;
        return this.answers && this.asked > this.upAfter;
      }),
    }),
  );
}

// Stands in for running commands: answers `t3 --version` and supervisord's pid of t3 (each ask the next of `pids`, then
// the last), records everything else.
class Runner {
  calls: string[][] = [];
  t3: string;
  pids: string[] = [];
  constructor(t3 = 't3 v0.1.6') {
    this.t3 = t3;
  }
  run = (cmd: readonly string[]): Effect.Effect<Ran> =>
    Effect.sync(() => {
      this.calls.push([...cmd]);
      if (cmd.at(-2) === 'pid' && cmd.at(-1) === 't3')
        return { code: 0, stdout: `${(this.pids.length > 1 ? this.pids.shift() : this.pids[0]) ?? ''}\n` };
      return { code: 0, stdout: cmd.at(-1) === 't3 --version' ? this.t3 : '' };
    });
}

const SIX: Settings = { hours: 6, waitHours: 4, onBusy: 'defer' };

class Clock {
  t = 1_800_000_000_000; // epoch ms
  now = (): number => this.t;
}

// The updater and waiter over a fake's commands and T3, run once.
function world<A, E>(
  r: { run: (cmd: readonly string[]) => Effect.Effect<Ran> },
  t3: FakeT3,
  body: (s: {
    updater: ToolboxUpdaterService['Service'];
    waiter: ToolboxWaiterService['Service'];
  }) => Effect.Effect<A, E>,
  clock: Clock = new Clock(),
  waiterPath = join(dir, 'waiter.json'),
  settings: Settings = SIX,
): Promise<A> {
  const exec = Layer.succeed(ToolboxExecService, ToolboxExecService.of({ run: r.run }));
  const base = Layer.mergeAll(exec, t3.layer, ToolboxToolsService.layer.pipe(Layer.provide(exec)));
  const updater = ToolboxUpdaterService.layer({ pollMs: 0, startMs: 50 }).pipe(Layer.provide(base));
  const waiter = ToolboxWaiterService.layer(settings, { path: waiterPath, clock: clock.now }).pipe(
    Layer.provide(updater),
  );
  return Effect.runPromise(
    Effect.gen(function* running() {
      return yield* body({ updater: yield* ToolboxUpdaterService, waiter: yield* ToolboxWaiterService });
    }).pipe(Effect.provide(Layer.mergeAll(updater, waiter))),
  );
}

test('reads the running version from the server binary path', () => {
  expect(runningT3(PS_015)).toBe('0.1.5');
  expect(runningT3('python3 app.py\n')).toBe('');
});

test('restarts T3 when a newer one is installed and nothing runs', async () => {
  const t3 = new FakeT3();
  expect(await world(new Runner(), t3, ({ updater }) => updater.alignT3(PS_015, waiting))).toBe('restarted');
  expect(t3.restarts).toBe(1);
});

test('a T3 that does not answer after its restart goes back to the version before, which is held', async () => {
  const r = new Runner();
  const t3 = new FakeT3(false, false);
  const state = join(dir, 'tools.json');
  expect(await world(r, t3, ({ updater }) => updater.alignT3(PS_015, waiting, state))).toBe('restarted');
  expect(r.calls.some((c) => c.at(-1)?.endsWith('install_t3 0.1.5'))).toBe(true);
  expect(t3.restarts).toBe(2);
  const held = JSON.parse(readFileSync(state, 'utf8')) as { held: Record<string, unknown> };
  expect(held.held['t3']).toMatchObject({ version: '0.1.6', previous: '0.1.5', check: 'server' });
});

test('a restarted T3 still running is waited for past a minute, as a release upgrading its database is', async () => {
  const r = new Runner();
  r.pids = ['4117'];
  const t3 = new FakeT3();
  t3.upAfter = 30; // 30 asks: 2.5 minutes at the 5 seconds between them
  const state = join(dir, 'tools-slow.json');
  expect(await world(r, t3, ({ updater }) => updater.alignT3(PS_015, waiting, state))).toBe('restarted');
  expect(t3.restarts).toBe(1);
  expect(r.calls.some((c) => c.at(-1)?.includes('install_t3'))).toBe(false);
  expect(existsSync(state)).toBe(false);
});

test('a restarted T3 that never answers while it runs is held once its time to start is up', async () => {
  const r = new Runner();
  r.pids = ['4117'];
  const t3 = new FakeT3(false, false);
  const state = join(dir, 'tools-silent.json');
  await world(r, t3, ({ updater }) => updater.alignT3(PS_015, waiting, state));
  expect(t3.restarts).toBe(2);
  expect(t3.asked).toBeGreaterThan(30);
  const held = JSON.parse(readFileSync(state, 'utf8')) as { held: Record<string, unknown> };
  expect(held.held['t3']).toMatchObject({ version: '0.1.6', previous: '0.1.5', check: 'server' });
});

test('a restarted T3 that exits and is started again is held at once, without waiting out its time to start', async () => {
  const r = new Runner();
  r.pids = ['4117', '4117', '4130'];
  const t3 = new FakeT3(false, false);
  const state = join(dir, 'tools-crash.json');
  await world(r, t3, ({ updater }) => updater.alignT3(PS_015, waiting, state));
  expect(t3.asked).toBe(2);
  expect(t3.restarts).toBe(2);
  const held = JSON.parse(readFileSync(state, 'utf8')) as { held: Record<string, unknown> };
  expect(held.held['t3']).toMatchObject({ version: '0.1.6', check: 'server' });
});

test('never restarts mid-turn', async () => {
  const t3 = new FakeT3(true);
  expect(await world(new Runner(), t3, ({ updater }) => updater.alignT3(PS_015, waiting))).toBe('busy');
  expect(t3.restarts).toBe(0);
});

test('a long wait is written down for the hub and cleared on restart', async () => {
  const t3 = new FakeT3(true);
  const align = () => world(new Runner(), t3, ({ updater }) => updater.alignT3(PS_015, waiting));
  await align();
  const first = JSON.parse(readFileSync(waiting, 'utf8')) as { installed: string; running: string; since: number };
  expect([first.installed, first.running]).toEqual(['0.1.6', '0.1.5']);
  await align();
  expect((JSON.parse(readFileSync(waiting, 'utf8')) as { since: number }).since).toBe(first.since);
  t3.running = false;
  expect(await align()).toBe('restarted');
  expect(existsSync(waiting)).toBe(false);
});

test("the Python updater's waiting file keeps its since", async () => {
  // as agent-updater wrote it: json.dump, no spaces after the separators it leaves out, a float since
  writeFileSync(join(dir, 'w.json'), '{"installed": "0.1.6", "running": "0.1.5", "since": 1794000000.25}');
  await world(new Runner(), new FakeT3(), ({ updater }) =>
    updater.noteWaiting('0.1.5', '0.1.6', join(dir, 'w.json'), 1795000000),
  );
  expect(JSON.parse(readFileSync(join(dir, 'w.json'), 'utf8'))).toEqual({
    installed: '0.1.6',
    running: '0.1.5',
    since: 1794000000.25,
  });
});

test('an Accounts app that cannot say counts as busy', async () => {
  const t3 = new FakeT3(false, true, true);
  expect(await world(new Runner(), t3, ({ updater }) => updater.alignT3(PS_015, waiting))).toBe('busy');
  expect(t3.restarts).toBe(0);
});

test('the same version or an unknown one leaves T3 alone', async () => {
  const t3 = new FakeT3();
  expect(await world(new Runner('t3 v0.1.5'), t3, ({ updater }) => updater.alignT3(PS_015, waiting))).toBe('current');
  expect(await world(new Runner(), t3, ({ updater }) => updater.alignT3('no t3 here\n', waiting))).toBe('unknown');
  expect(t3.restarts).toBe(0);
});

test('installs only when due and never when off', async () => {
  const stamp = join(dir, 'stamp');
  const r = new Runner();
  await world(r, new FakeT3(), ({ updater }) =>
    Effect.gen(function* checking() {
      expect(yield* updater.due(SIX, Date.now(), stamp)).toBe(true);
      yield* updater.updateTools(stamp, FEEDS, [], join(dir, 'tools.json'));
      expect(r.calls[0]?.at(-1)).toContain('tidy_tools');
      expect(r.calls[0]?.slice(0, 2)).toEqual(['nice', '-n']);
      expect(yield* updater.due(SIX, Date.now(), stamp)).toBe(false);
      expect(yield* updater.due(SIX, Date.now() + 6 * HOUR_MS + 1000, stamp)).toBe(true);
      rmSync(stamp);
      expect(yield* updater.due({ ...SIX, hours: 0 }, Date.now(), stamp)).toBe(false);
    }),
  );
});

test.each([
  ['t3 v0.1.6', '0.1.6'],
  ['0.2.0-beta.1\n', '0.2.0-beta.1'],
  ['', ''],
])('version parsing %p', (text, want) => {
  expect(version(text)).toBe(want);
});

test('settings come from the environment with their defaults', () => {
  expect(settingsFrom({})).toEqual({ hours: 6, waitHours: 4, onBusy: 'defer' });
  expect(settingsFrom({ AGENTLAB_UPDATE_HOURS: '0', AGENTLAB_ON_BUSY: 'resume' }).onBusy).toBe('resume');
  expect(settingsFrom({ AGENTLAB_UPDATE_HOURS: '12' }).hours).toBe(12);
});

test('waits while busy, then restarts once idle', async () => {
  const t3 = new FakeT3(true);
  const clock = new Clock();
  const r = new Runner();
  const step = () => world(r, t3, ({ waiter }) => waiter.step(PS_015, waiting), clock);
  expect(await step()).toBe('busy');
  clock.t += HOUR_MS;
  expect(await step()).toBe('busy');
  t3.running = false;
  expect(await step()).toBe('restarted');
  expect(t3.restarts).toBe(1);
});

test('defers at the end of the window, also across restarts of the worker', async () => {
  const t3 = new FakeT3(true);
  const clock = new Clock();
  const r = new Runner();
  const step = () => world(r, t3, ({ waiter }) => waiter.step(PS_015, waiting), clock); // a new service each time
  expect(await step()).toBe('busy');
  clock.t += 4 * HOUR_MS;
  expect(await step()).toBe('deferred');
  clock.t += MINUTE_MS;
  expect(await step()).toBe('deferred');
  expect(t3.restarts).toBe(0);
});

test('a waiter.json from before the ms release holds seconds, and is read as such', async () => {
  const t3 = new FakeT3(true);
  const clock = new Clock();
  const path = join(dir, 'waiter.json');
  const step = () => world(new Runner(), t3, ({ waiter }) => waiter.step(PS_015, waiting), clock, path);
  const until = clock.t + HOUR_MS;
  // deferred until an hour from now, written in epoch seconds without a version
  writeFileSync(path, JSON.stringify({ since: null, until: until / SECOND_MS }));
  expect(await step()).toBe('deferred');
  clock.t += 2 * HOUR_MS;
  expect(await step()).toBe('busy');
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ v: 2, since: clock.t, until }); // written again in ms
});

test('resume restarts and leaves the cut-off turns to T3', async () => {
  const t3 = new FakeT3(true);
  const clock = new Clock();
  const r = new Runner();
  const step = () =>
    world(r, t3, ({ waiter }) => waiter.step(PS_015, waiting), clock, join(dir, 'waiter.json'), {
      ...SIX,
      onBusy: 'resume',
    });
  expect(await step()).toBe('busy');
  clock.t += 4 * HOUR_MS;
  expect(await step()).toBe('resumed');
  expect(t3.restarts).toBe(1);
  expect(r.calls.some((c) => c.includes('send'))).toBe(false); // nothing is said to the chats
});

test('the pool moves to a newer TeamClaude only while idle, and is left alone when not running', async () => {
  const started = join(dir, 'pool-version');
  const calls: string[][] = [];
  const pool = {
    run: (cmd: readonly string[]): Effect.Effect<Ran> =>
      Effect.sync(() => {
        calls.push([...cmd]);
        return { code: 0, stdout: cmd.at(-1) === 'teamclaude --version' ? 'teamclaude 2.1.0' : '' };
      }),
  };
  const align = (t3: FakeT3) => world(pool, t3, ({ updater }) => updater.alignPool(started));
  expect(await align(new FakeT3())).toBe('unknown');
  writeFileSync(started, 'teamclaude 2.0.9\n');
  expect(await align(new FakeT3(true))).toBe('busy');
  expect(await align(new FakeT3())).toBe('restarted');
  expect(calls.at(-1)).toEqual([...SUPERVISOR, 'restart', 'pool']);
  writeFileSync(started, 'teamclaude 2.1.0\n');
  expect(await align(new FakeT3())).toBe('current');
});
