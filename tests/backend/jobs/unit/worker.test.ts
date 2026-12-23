// Ported from host/tests/test_host.py: Jobs (the admin's Manage jobs). JobMachine and MachineTable tested host/fsm.py's
// job machine, which BullMQ's job states replace (see the README's table).
import { describe, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Manage } from '@agentlab/core/host';
import { UnrecoverableError, type Job } from 'bullmq';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { DeploysApplierService } from '#backend/src/features/deploys/index.ts';
import { manageJob, requestJob } from '#backend/src/features/jobs/utils/defs.ts';
import { command } from '#backend/src/features/deploys/utils/manage.ts';
import { daily, plans } from '#backend/src/features/jobs/utils/schedules.ts';
import {
  agentctlEnv,
  DETAIL_LINES,
  jsonReply,
  LOST_AFTER_MS,
  summary,
  unitName,
  type UnitRun,
} from '#backend/src/features/deploys/utils/units.ts';
import { failure } from '#backend/src/features/jobs/utils/worker.ts';
import { run } from '#backend/src/core/run.ts';
import { now } from '#backend/src/core/utils/clock.ts';
import { fakeHost, fakeJob, handlers, rejection, type Fake } from '#tests/backend/support/host/helpers.ts';

const argv = (raw: unknown): string[] => command(Manage.parse(raw))[0];
const live = new AbortController().signal; // a run nobody cancels
const agentctlRun = (host: Fake['host'], job: Job, args: string[], pollMs?: number) =>
  Effect.runPromise(DeploysApplierService.make(host).run(job, args, pollMs));

describe('commands', () => {
  test('are checked and never options', () => {
    expect(argv({ op: 'agent.add', id: 'lina', email: 'Lina@example.com', memory: '8g', cpus: '2' })).toEqual([
      'agent',
      'add',
      'lina',
      'lina@example.com',
      '--memory',
      '8g',
      '--cpus',
      '2',
    ]);
    expect(argv({ op: 'agent.add', id: 'lina', email: 'lina@example.com', cpus: 2 })).toEqual([
      'agent',
      'add',
      'lina',
      'lina@example.com',
      '--cpus',
      '2',
    ]);
    expect(argv({ op: 'agent.remove', id: 'lina', deleteData: true })).toEqual(['agent', 'remove', 'lina', '--yes']);
    expect(argv({ op: 'agent.remove', id: 'lina', deleteData: false })).toEqual([
      'agent',
      'remove',
      'lina',
      '--keep-data',
    ]);
    expect(argv({ op: 'storage.set', personSize: 'auto', hostReserve: '15%' })).toEqual([
      'storage',
      'set',
      '--person-size',
      'auto',
      '--host-reserve',
      '15%',
    ]);
    expect(argv({ op: 'address.set', shortHost: 'Box' })).toEqual(['address', 'set', 'box']);
    expect(argv({ op: 'address.set', shortHost: 'auto' })).toEqual(['address', 'set', 'auto']);
    expect(argv({ op: 'disk.remove', disk: 'a-b' })).toEqual(['disk', 'remove', 'a-b', '--yes']);
    expect(argv({ op: 'disk.archive', disk: 'a-b' })).toEqual(['disk', 'remove', 'a-b', '--yes', '--archive']);
    expect(argv({ op: 'disk.peek', disk: 'a-b' })).toEqual(['disk', 'peek', 'a-b']);
    expect(argv({ op: 'stack.deploy', stack: 'agentlab-hub' })).toEqual(['apply', '--stack', 'agentlab-hub']);
    expect(argv({ op: 'companion.remove', companion: 'helper' })).toEqual(['companion', 'remove', '-', 'helper']);
    expect(argv({ op: 'channel.move', id: 'work-slack', companion: 'helper' })).toEqual([
      'channel',
      'move',
      'work-slack',
      'helper',
    ]);
    expect(argv({ op: 'channel.rename', id: 'work-slack', label: ' Work Slack ' })).toEqual([
      'channel',
      'rename',
      'work-slack',
      'Work Slack',
    ]);
    for (const bad of [
      { op: 'disk.remove', disk: '../etc' },
      { op: 'disk.peek', disk: '--config=/x' },
      { op: 'agent.add', id: '--yes', email: 'a@b.co' },
      { op: 'agent.add', id: 'ok', email: '-x@b.co --config=/etc/passwd' },
      { op: 'agent.set', id: 'ok', memory: '--force' },
      { op: 'agent.set', id: 'ok' },
      { op: 'agent.remove', id: 'lina', deleteData: 'yes' },
      { op: 'storage.set', personSize: '1g; rm -rf /' },
      { op: 'storage.set' },
      { op: 'address.set', shortHost: '--config=/x' },
      { op: 'address.set', shortHost: 'box.tail1.ts.net' },
      { op: 'stack.deploy', stack: 'coolify' },
      { op: 'channel.add', id: 'work-irc', app: 'irc', owner: 'a@b.co', label: 'IRC' },
      { op: 'companion.remove', companion: '-rf' },
      { op: 'channel.move', id: 'work-slack', companion: '--yes' },
      { op: 'channel.rename', id: 'work-slack', label: '--config=/x' },
      { op: 'channel.rename', id: 'work-slack', label: 'x'.repeat(41) },
      { op: 'shell' },
    ]) {
      expect(Manage.safeParse(bad).success).toBe(false);
    }
  });

  test("a job's title names what it does", () => {
    expect(manageJob.title({ job: Manage.parse({ op: 'agent.set', id: 'omar', memory: '4g' }), by: 'a' })).toBe(
      'Resize omar',
    );
  });

  test('a request job never carries a secret', () => {
    const secret = { id: '1700000000000-0000abcd', companion: 'helper', at: 1, action: 'secret', key: 'k', value: 'v' };
    expect(requestJob.schema.safeParse({ agent: 'sara', request: secret }).success).toBe(false);
    const restart = { id: '1700000000000-0000abcd', companion: 'helper', at: 1, action: 'restart' };
    expect(requestJob.schema.safeParse({ agent: 'sara', request: restart }).success).toBe(true);
  });
});

describe("agentctl's answer", () => {
  test('the line worth showing: its error, else its last warning, else Done.', () => {
    expect(summary('  deploy agentlab-agent-lina\n! Cloudflare was not updated\n', true)).toBe(
      'Cloudflare was not updated',
    );
    expect(summary('step\n', true)).toBe('Done.');
    expect(summary('step\nerror: no such agent\n', false)).toBe('no such agent');
    expect(summary('step\nneeds action: run setup\n', false)).toBe('run setup');
    expect(summary('step\nboom\n', false)).toBe('boom');
  });

  test('an error keeps the indented lines agentctl lists under it, the first few of them', () => {
    const failed = [
      'backup 2026-01-02: 23 databases, 9 queues, 2 failed',
      'error: some databases could not be backed up:',
      '  queues/channels-sara: valkey.sock: NOPERM',
      '  queues/channels-lina: valkey.sock: NOPERM',
      'Error: crashed', // a stack trace after it is not part of it
      '    at main (main.ts:1:1)',
      '',
    ].join('\n');
    expect(summary(failed, false)).toBe(
      'some databases could not be backed up:\n  queues/channels-sara: valkey.sock: NOPERM\n  queues/channels-lina: valkey.sock: NOPERM',
    );
    const many = Array.from({ length: DETAIL_LINES + 3 }, (_, i) => `  queues/q${i}: down`);
    const kept = summary(['error: some databases could not be backed up:', ...many].join('\n'), false).split('\n');
    expect(kept).toEqual(['some databases could not be backed up:', ...many.slice(0, DETAIL_LINES), '  and 3 more']);
  });

  test('--json: its one object after whatever it printed first', () => {
    expect(jsonReply('$ agentctl --json x\n{"ok": true, "messages": ["a", "b"]}')).toEqual({
      ok: true,
      message: 'a; b',
    });
    expect(jsonReply('{"ok": false, "error": "no"}')).toEqual({ ok: false, message: 'no' });
    expect(jsonReply('Traceback ...')).toBeUndefined();
  });
});

// A systemd-run that runs nothing; `finish` writes the run's output and exit code as the unit would.
function units(fake: Fake): { started: string[][]; active: Set<string>; finish: (code: number, text: string) => void } {
  const started: string[][] = [];
  const active = new Set<string>();
  let last: { log: string; rc: string; unit: string } | undefined;
  fake.answer = (cmd) => {
    if (cmd[0] === 'systemd-run') {
      started.push(cmd);
      const log = cmd.find((c) => c.startsWith('StandardOutput=append:'))?.slice('StandardOutput=append:'.length);
      const unit = cmd[cmd.indexOf('--unit') + 1] ?? '';
      last = { log: log ?? '', rc: cmd[cmd.indexOf('-c') + 2] ?? '', unit };
      active.add(unit);
    }
    if (cmd[0] === 'systemctl' && cmd[1] === 'is-active')
      return { code: 0, out: active.has(cmd[2] ?? '') ? 'active' : 'inactive' };
    return { code: 0, out: '' };
  };
  return {
    started,
    active,
    finish: (code, text) => {
      if (!last) throw new Error('nothing started');
      appendFileSync(last.log, text);
      writeFileSync(last.rc, `${code}\n`);
      active.delete(last.unit);
    },
  };
}

describe('a job runs agentctl in its own unit', () => {
  test('and reports its exit', async () => {
    const fake = fakeHost();
    const u = units(fake);
    const job = fakeJob('manage-1');
    const running = agentctlRun(fake.host, job, ['agent', 'add', 'lina', 'lina@example.com'], 5);
    await Bun.sleep(20);
    const cmd = u.started[0] ?? [];
    expect(cmd.slice(0, 3)).toEqual(['systemd-run', '--unit', unitName('manage-1', 1)]);
    expect(cmd).toContain('Slice=agentlab.slice');
    expect(cmd).toContain('MemoryMax=4G');
    expect(cmd.slice(-5)).toEqual(['/repo/cli/agentctl', 'agent', 'add', 'lina', 'lina@example.com']);
    expect((job.data as { run?: UnitRun }).run?.unit).toBe('agentlab-job-manage-1-1'); // kept while it runs
    u.finish(0, '  deploy agentlab-agent-lina\n! Cloudflare was not updated\n');
    const ended = await running;
    expect(ended.code).toBe(0);
    expect(summary(ended.output, true)).toBe('Cloudflare was not updated');
    expect((job.data as { run?: unknown }).run).toBeUndefined();
    const log = readFileSync(join(fake.host.paths.watch, 'jobs', 'manage-1.log'), 'utf8');
    expect(log).toStartWith('$ agentctl agent add lina lina@example.com\n');
  });

  test('a job picked up again after its worker died follows the same run, never a second one', async () => {
    const fake = fakeHost();
    const u = units(fake);
    const dir = join(fake.host.paths.watch, 'jobs');
    mkdirSync(dir, { recursive: true });
    const run: UnitRun = {
      unit: 'agentlab-job-manage-2-1',
      rc: join(dir, 'manage-2.rc'),
      log: join(dir, 'manage-2.log'),
      from: 0,
      startedMs: now(),
    };
    writeFileSync(run.log, '$ agentctl agent set omar --memory 4g\n');
    u.active.add(run.unit);
    const job = fakeJob('manage-2', { run });
    const following = agentctlRun(fake.host, job, ['agent', 'set', 'omar', '--memory', '4g'], 5);
    await Bun.sleep(20);
    writeFileSync(run.rc, '0\n');
    expect((await following).code).toBe(0);
    expect(u.started).toEqual([]);
  });

  test('a unit gone without an exit code fails the try, so the job tries again', async () => {
    const fake = fakeHost();
    units(fake);
    const dir = join(fake.host.paths.watch, 'jobs');
    mkdirSync(dir, { recursive: true });
    const run: UnitRun = {
      unit: 'agentlab-job-manage-3-1',
      rc: join(dir, 'manage-3.rc'),
      log: join(dir, 'manage-3.log'),
      from: 0,
      startedMs: now() - LOST_AFTER_MS - SECOND_MS,
    };
    const job = fakeJob('manage-3', { run });
    expect((await rejection(agentctlRun(fake.host, job, ['x'], 5))).message).toContain('stopped without an exit code');
  });

  test('systemd-run refusing is a failed try with its reason in the log', async () => {
    const fake = fakeHost();
    fake.answer = (cmd) => (cmd[0] === 'systemd-run' ? { code: 1, out: 'Unit already exists' } : { code: 0, out: '' });
    expect((await rejection(agentctlRun(fake.host, fakeJob('manage-4'), ['x'], 5))).message).toContain(
      'could not start',
    );
    expect(readFileSync(join(fake.host.paths.watch, 'jobs', 'manage-4.log'), 'utf8')).toContain('Unit already exists');
  });
});

describe('units', () => {
  test('a command past its time is killed and not waited for, even with a child holding its output', async () => {
    const started = Date.now();
    const ran = await run(['sh', '-c', 'sleep 5 & sleep 5'], { timeoutMs: 300 });
    expect(ran.code).toBe(1);
    expect(ran.out).toStartWith('TimeoutExpired:');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test('a cancelled command says stopped once it exited, killed when it ignored SIGTERM', async () => {
    const stopped = await run(['sleep', '30'], { signal: AbortSignal.timeout(100) });
    expect(stopped.out).toBe('Cancelled: sleep 30 was stopped');
    const ran = await run(['sh', '-c', "trap '' TERM; sleep 30"], { signal: AbortSignal.timeout(300) });
    expect(ran.out).toEndWith('ignored SIGTERM for 5 s and was killed');
  }, 15_000);

  test('a command can be followed line by line as it prints, and still gives its whole output', async () => {
    const seen: string[] = [];
    const ran = await run(['sh', '-c', 'echo one; sleep 0.1; printf "two\\nthree"'], { onLine: (l) => seen.push(l) });
    expect(seen).toEqual(['one', 'two', 'three']);
    expect(ran).toEqual({ code: 0, out: 'one\ntwo\nthree' });
  });

  test("agentctl in a unit gets the watcher's config, which a transient unit would not inherit", () => {
    expect(agentctlEnv({ AGENTLAB_CONFIG: '/etc/agentlab/x.toml', HOME: '/root' })).toEqual([
      '--setenv=AGENTLAB_CONFIG=/etc/agentlab/x.toml',
    ]);
    expect(agentctlEnv({})).toEqual([]);
  });

  test('the update and the backup run below the agents, capped in their pool, and a stuck backup is stopped', async () => {
    const pool = ['Slice=agentlab.slice', 'MemoryHigh=3G', 'MemoryMax=4G', 'MemorySwapMax=0', 'TimeoutStopSec=60'];
    for (const [name, props] of [
      ['update', [...pool, 'Nice=10', 'IOSchedulingClass=idle']],
      ['backup', [...pool, 'Nice=10', 'IOSchedulingClass=idle', 'RuntimeMaxSec=3h']],
    ] as const) {
      const fake = fakeHost();
      const u = units(fake);
      const handler = handlers(fake.host, { pollMs: 5 }).find((h) => h.def.name === name);
      const running = handler?.run({}, fakeJob(`${name}-1`), live);
      await Bun.sleep(20);
      const cmd = u.started[0] ?? [];
      const set = cmd.flatMap((c, i) => (cmd[i - 1] === '-p' && !c.startsWith('Standard') ? [c] : []));
      expect(set).toEqual([...props]);
      u.finish(0, 'done\n');
      expect(await running).toMatchObject({ ok: true });
    }
  });
});

describe('chores', () => {
  test("the cleanup runs in a process of its own at low priority, its result the job's", async () => {
    const fake = fakeHost();
    const result = { report: ['sara: no worktrees'], freed: 0 };
    fake.answer = () => ({ code: 0, out: `sara: no worktrees\nresult: ${JSON.stringify(result)}\n[log] closing` });
    const janitorJob = handlers(fake.host, { main: '/release/apps/host/src/main.ts' }).find(
      (h) => h.def.name === 'janitor',
    );
    expect(await janitorJob?.run({ why: 'scheduled' }, fakeJob('j-1'), live)).toEqual(result);
    const [call] = fake.calls;
    expect(call?.cmd.slice(0, 6)).toEqual(['nice', '-n', '10', 'ionice', '-c', '3']);
    expect(call?.cmd.slice(-4)).toEqual(['/release/apps/host/src/main.ts', 'janitor', '--why', 'scheduled']);
    expect(call?.opts.timeoutMs).toBeGreaterThan(3600_000);
  });

  test('the T3 frontend build runs in a process of its own, with hours to finish, its result the job’s', async () => {
    const fake = fakeHost();
    const result = { t3: '0.1.16', release: 'r1' };
    fake.answer = () => ({ code: 0, out: `step: Building\nresult: ${JSON.stringify(result)}\n` });
    const build = handlers(fake.host, { main: '/release/apps/backend/src/entry/host.ts' }).find(
      (h) => h.def.name === 't3-frontend',
    );
    expect(build?.def.queue).toBe('host-chores');
    expect(await build?.run({ why: 'from the hub' }, fakeJob('t-1'), live)).toEqual(result);
    expect(fake.calls[0]?.cmd.slice(-2)).toEqual(['/release/apps/backend/src/entry/host.ts', 't3-frontend-build']);
    expect(fake.calls[0]?.opts.timeoutMs).toBeGreaterThan(3600_000);
  });

  test('a T3 frontend build that failed says why, as the overlay not being in the release', async () => {
    const fake = fakeHost();
    fake.answer = () => ({ code: 1, out: 'failed: the T3 frontend overlay is not in this release yet\n' });
    const build = handlers(fake.host, { main: 'main.ts' }).find((h) => h.def.name === 't3-frontend');
    expect((await rejection(build?.run({ why: 'scheduled' }, fakeJob('t-2'), live))).message).toContain(
      'the T3 frontend overlay is not in this release yet',
    );
  });

  test('a cleanup preview runs the same cleanup dry', async () => {
    const fake = fakeHost();
    fake.answer = () => ({ code: 0, out: `result: ${JSON.stringify({ report: [], freed: 0, items: [] })}` });
    const preview = handlers(fake.host, { main: 'main.ts' }).find((h) => h.def.name === 'janitor-preview');
    expect(await preview?.run({}, fakeJob('p-1'), live)).toEqual({ report: [], freed: 0, items: [] });
    expect(fake.calls[0]?.cmd.slice(-5)).toEqual(['main.ts', 'janitor', '--dry', '--why', 'preview']);
  });

  test("each step the cleanup's process prints becomes its job's progress", async () => {
    const fake = fakeHost();
    fake.answer = (_cmd, o) => {
      o.onLine?.("step: Checking sara's processes…");
      o.onLine?.('sara: no worktrees');
      o.onLine?.("step: Looking for agentlab's leftovers on the host…");
      return { code: 0, out: `result: ${JSON.stringify({ report: [], freed: 0 })}` };
    };
    const preview = handlers(fake.host, { main: 'main.ts' }).find((h) => h.def.name === 'janitor-preview');
    const job = fakeJob('p-1');
    await preview?.run({}, job, live);
    expect((job as unknown as { progress: unknown[] }).progress).toEqual([
      { step: "Checking sara's processes…" },
      { step: "Looking for agentlab's leftovers on the host…" },
    ]);
  });

  test('a chore whose process failed fails the try with its last line', async () => {
    const fake = fakeHost();
    fake.answer = () => ({ code: 1, out: 'walking\nError: EACCES: permission denied' });
    const deps = handlers(fake.host, {}).find((h) => h.def.name === 'deps-upgrade');
    expect((await rejection(deps?.run({}, fakeJob('d-1'), live))).message).toBe('Error: EACCES: permission denied');
    fake.answer = () => ({ code: 0, out: 'no result line' });
    expect((await rejection(deps?.run({}, fakeJob('d-2'), live))).message).toBe('no result line');
  });

  test('a chore whose process was lost mid-step says it ended there, never the step as if it were the reason', async () => {
    const fake = fakeHost();
    fake.answer = () => ({ code: 1, out: 'step: Running tests/backend/deps (3 of 40)' });
    const deps = handlers(fake.host, { main: 'main.ts' }).find((h) => h.def.name === 'deps-upgrade');
    expect((await rejection(deps?.run({}, fakeJob('d-1'), live))).message).toBe(
      'deps-upgrade ended with code 1 and no result while: Running tests/backend/deps (3 of 40)',
    );
    expect(failure(['step: Copying the release'])).toBeUndefined();
  });

  test('heavy jobs never start while the disk budget is at its block level: they fail at once with why', async () => {
    const fake = fakeHost();
    const at = Date.now();
    const part = { key: 'pool', label: 'Agents', bytes: 90e9, cap: 72e9, inPool: true };
    fake.host.store.dump('usage.json', {
      budget: { at, budget: 100e9, used: 96e9, pct: 96, pool: 'block', level: 'block', parts: [part] },
    });
    const all = handlers(fake.host, {});
    for (const [name, data, what] of [
      ['deps-upgrade', {}, 'The dependency upgrade'],
      ['backup', {}, 'The backup'],
      ['convert', { disk: 'pool', by: 'admin' }, 'Converting the pool disk'],
      ['t3-frontend', { why: 'scheduled' }, 'The T3 frontend build'],
    ] as const) {
      const error = await rejection(all.find((h) => h.def.name === name)?.run(data, fakeJob(`${name}-1`), live));
      expect(error).toBeInstanceOf(UnrecoverableError);
      expect(error.message).toStartWith(`${what} refused: agentlab's pool uses 96 GB of its 100 GB budget (96%`);
    }
    expect(fake.calls).toEqual([]); // nothing ran
  });

  test("a chore that threw fails with its own reason, never Bun's crash report around it", async () => {
    const fake = fakeHost();
    const why = 'could not start from the release: ENOENT: no such file or directory';
    const stack = `      at depsUpgrade (/release/apps/host/src/deps/upgrade.ts:672:15)\n\nBun v1.4.5 (Linux x64)`;
    fake.answer = () => ({ code: 1, out: `step: Copying the release\nfailed: ${why}\nError: ${why}\n${stack}` });
    const deps = handlers(fake.host, {}).find((h) => h.def.name === 'deps-upgrade');
    expect((await rejection(deps?.run({}, fakeJob('d-1'), live))).message).toBe(why);
    // a crash past main's own catch: its error line, not the banner or the stack
    const crash = `671 |     throw new Error(c.error);\n          ^\nerror: ${why}\n${stack}`;
    fake.answer = () => ({ code: 1, out: crash });
    expect((await rejection(deps?.run({}, fakeJob('d-2'), live))).message).toBe(`error: ${why}`);
    expect(
      failure(['RangeError: Maximum call stack size exceeded', '      at f (x.ts:1:1)', 'Bun v1.4.5 (Linux x64)']),
    ).toBe('RangeError: Maximum call stack size exceeded');
  });

  test('a dependency job runs the run; one started while a run is in flight joins it and ends', async () => {
    const fake = fakeHost();
    const result = { report: { upgraded: [], held: [], deferred: [], flakes: [] } };
    fake.answer = () => ({ code: 0, out: `result: ${JSON.stringify(result)}` });
    const deps = handlers(fake.host, { main: 'main.ts' }).find((h) => h.def.name === 'deps-upgrade');
    expect(await deps?.run({}, fakeJob('d-1'), live)).toEqual(result);
    expect(fake.calls[0]?.cmd.slice(-2)).toEqual(['main.ts', 'deps-upgrade']);
    fake.answer = () => ({ code: 0, out: `result: ${JSON.stringify({ joined: 'repeat:deps-upgrade:1' })}` });
    expect(await deps?.run({}, fakeJob('d-2'), live)).toEqual({
      ok: true,
      message: 'Joined the dependency run in flight (repeat:deps-upgrade:1)',
    });
  });
});

describe('the manage worker', () => {
  test("agentctl's no fails the job at once with its words, on the hub's feed", async () => {
    const fake = fakeHost();
    const u = units(fake);
    const manage = handlers(fake.host, { pollMs: 5 }).find((h) => h.def.name === 'manage');
    const job = fakeJob('manage-5', {}, 0, 4);
    const data = { job: Manage.parse({ op: 'agent.set', id: 'omar', memory: '4g' }), by: 'admin@example.com' };
    const running = manage?.run(data, job, live);
    await Bun.sleep(20);
    u.finish(1, 'error: omar has no such limit\n');
    expect(await rejection(running)).toBeInstanceOf(UnrecoverableError);
    await Bun.sleep(10);
    const [event] = fake.host.events.list(['agents']);
    expect(event).toMatchObject({ title: 'Resize omar failed', detail: 'omar has no such limit', ok: false });
  });

  test('a done job is on the feed with its summary', async () => {
    const fake = fakeHost();
    const u = units(fake);
    const manage = handlers(fake.host, { pollMs: 5 }).find((h) => h.def.name === 'manage');
    const data = { job: Manage.parse({ op: 'agent.remove', id: 'omar', deleteData: false }), by: 'a' };
    const running = manage?.run(data, fakeJob('manage-6'), live);
    await Bun.sleep(20);
    u.finish(0, 'removed\n');
    expect(await running).toEqual({ ok: true, message: 'Done.' });
    expect(fake.host.events.list(['agents'])[0]).toMatchObject({ title: 'Remove omar (files kept) done', ok: true });
  });

  test("a conversion is started again, then followed by its state file to the end, its progress the job's", async () => {
    const fake = fakeHost();
    const u = units(fake);
    const convert = handlers(fake.host, { pollMs: 5, convertPollMs: 5 }).find((h) => h.def.name === 'convert');
    const progress: unknown[] = [];
    const job = fakeJob('convert-1');
    (job as unknown as { updateProgress: (p: unknown) => Promise<void> }).updateProgress = async (p) => {
      await Promise.resolve();
      progress.push(p);
    };
    const state = join(fake.host.paths.state, 'convert-sara.json');
    mkdirSync(fake.host.paths.state, { recursive: true });
    writeFileSync(state, JSON.stringify({ state: 'paused', why: 'host restarted' }));
    u.active.add('agentlab-convert-sara');
    const running = convert?.run({ disk: 'sara', by: 'a' }, job, live);
    await Bun.sleep(20);
    expect(u.started[0]?.slice(-4)).toEqual(['storage', 'convert', 'sara', '--start']);
    writeFileSync(state, JSON.stringify({ state: 'copying', copied: 10, total: 100 }));
    u.finish(0, 'started\n');
    await Bun.sleep(30);
    writeFileSync(state, JSON.stringify({ state: 'done' }));
    expect(await running).toEqual({ ok: true, message: 'the sara disk is btrfs now' });
    expect(progress).toContainEqual({ state: 'copying', copied: 10, total: 100 });
  });

  test('a conversion whose unit never came up fails the try instead of holding the host queue', async () => {
    const fake = fakeHost();
    const u = units(fake);
    const convert = handlers(fake.host, { pollMs: 5, convertPollMs: 5, convertStartMs: 50 }).find(
      (h) => h.def.name === 'convert',
    );
    const job = fakeJob('convert-3');
    (job as unknown as { updateProgress: () => Promise<void> }).updateProgress = () => Promise.resolve();
    mkdirSync(fake.host.paths.state, { recursive: true });
    writeFileSync(join(fake.host.paths.state, 'convert-sara.json'), JSON.stringify({ state: 'starting' }));
    const running = convert?.run({ disk: 'sara', by: 'a' }, job, live);
    await Bun.sleep(20);
    u.finish(0, 'started\n');
    expect((await rejection(running)).message).toBe("the conversion's unit stopped while starting");
  });

  test('a conversion blocked by a missing tool fails for good, with why', async () => {
    const fake = fakeHost();
    const u = units(fake);
    const convert = handlers(fake.host, { pollMs: 5, convertPollMs: 5 }).find((h) => h.def.name === 'convert');
    const job = fakeJob('convert-2');
    (job as unknown as { updateProgress: () => Promise<void> }).updateProgress = () => Promise.resolve();
    mkdirSync(fake.host.paths.state, { recursive: true });
    const state = join(fake.host.paths.state, 'convert-omar.json');
    writeFileSync(state, JSON.stringify({ state: 'waiting' }));
    u.active.add('agentlab-convert-omar');
    const running = convert?.run({ disk: 'omar', by: 'a' }, job, live);
    await Bun.sleep(20);
    writeFileSync(state, JSON.stringify({ state: 'blocked', why: 'mkfs.btrfs is missing' }));
    expect(await rejection(running)).toBeInstanceOf(UnrecoverableError);
    expect(u.started).toEqual([]); // under way when the job started: followed, not started again
    expect(existsSync(state)).toBe(true);
  });
});

describe('schedules', () => {
  test("follow the cluster's times, off when it says so", () => {
    expect(daily('03:30')).toBe('30 3 * * *');
    expect(daily('3:05')).toBe('5 3 * * *');
    expect(daily('24:00')).toBeUndefined();
    expect(daily('soon')).toBeUndefined();
    const cfg = fakeHost().cfg;
    const on = plans({
      ...cfg,
      backups: { ...cfg.backups, enabled: true, time: '02:15' },
      updates: { ...cfg.updates, agentlab: 'daily', time: '04:00' },
    });
    expect([on.backup.pattern, on.update.pattern, on.janitor.pattern]).toEqual([
      '15 2 * * *',
      '0 4 * * *',
      '30 4,16 * * *',
    ]);
    const off = plans({
      ...cfg,
      backups: { ...cfg.backups, enabled: false },
      updates: { ...cfg.updates, agentlab: 'off' },
    });
    expect([off.backup.pattern, off.update.pattern]).toEqual([undefined, undefined]);
  });

  test('the dependency upgrade runs daily unless [updates] deps is "off"', () => {
    const cfg = fakeHost().cfg;
    expect(plans({ ...cfg, updates: { ...cfg.updates, deps: 'daily' } })['deps-upgrade'].pattern).toBe('15 5 * * *');
    expect(plans({ ...cfg, updates: { ...cfg.updates, deps: 'off' } })['deps-upgrade'].pattern).toBeUndefined();
  });
});
