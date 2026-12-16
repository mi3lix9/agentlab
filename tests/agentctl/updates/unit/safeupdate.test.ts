// Safe updates: the update machine, the heavy-work guard, and the last good release a failed deploy goes back to.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { next, Progress } from '#agentctl/src/features/updates/machine.ts';
import type { Probe } from '#agentctl/src/features/updates/safeupdate.service.ts';
import {
  HEAVY_EVERY_S,
  HEAVY_WAIT_S,
  memoryShort,
  ownUnit,
  SETTLE_S,
} from '#agentctl/src/features/updates/utils/safeupdate.ts';
import { Failed, LOCK_HOLDER_ENV, type UtilApi } from '#agentctl/src/core/util.ts';
import { quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { stacksOver, updatesWith } from '#tests/agentctl/support/update-parts.ts';

let done: () => void = () => undefined;
let dir = '';

beforeEach(() => {
  quiet();
  [dir, done] = tempDir();
});

afterEach(() => {
  delete process.env['AGENTLAB_RELEASE_FROM'];
  done();
});

const IDLE = { pressure: 'some avg10=0.50 avg60=0.10\n', meminfo: 'MemTotal: 1000 kB\nMemAvailable: 600 kB\n' };

interface Heavy {
  units?: string[] | (() => string[]);
  pressure?: string;
  meminfo?: string;
  self?: string;
}

// what the heavy-work check reads of the host
function probeOf(h: Heavy = {}): Probe {
  return {
    poolUnits: Effect.sync(() => (typeof h.units === 'function' ? h.units() : (h.units ?? []))),
    pressure: Effect.succeed(h.pressure ?? IDLE.pressure),
    meminfo: Effect.succeed(h.meminfo ?? IDLE.meminfo),
    self: Effect.succeed(h.self ?? ''),
  };
}

// the safe-update service over the folder of this test, with the host it is given
function safeOver(h: Heavy = {}, util: Partial<UtilApi> = {}) {
  return updatesWith({ releases: dir, probe: probeOf(h), util, layout: stacksOver(utilWith(util)).layout }).safe;
}

function release(name: string): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, '.built'), '');
}

const fresh = (): Progress => new Progress(0, Effect.succeed(0));

describe('Machine', () => {
  test('a healthy update: checking, deploying, verifying, done', async () => {
    const p = fresh();
    expect(await Effect.runPromise(p.send({ type: 'clear' }))).toBe('deploying');
    expect(await Effect.runPromise(p.send({ type: 'deployed' }))).toBe('verifying');
    expect(await Effect.runPromise(p.send({ type: 'healthy' }))).toBe('done');
    expect(p.steps.map((s) => s.state)).toEqual(['checking', 'deploying', 'verifying', 'done']);
  });

  test('an unhealthy one rolls back; a move the machine does not list throws', () => {
    expect(next('verifying', { type: 'unhealthy' })).toBe('rollingBack');
    expect(next('deploying', { type: 'unhealthy' })).toBe('rollingBack');
    expect(next('rollingBack', { type: 'rolledBack' })).toBe('rolledBack');
    expect(next('rollingBack', { type: 'rollbackFailed' })).toBe('failed');
    expect(() => next('done', { type: 'unhealthy' })).toThrow(Failed);
    expect(() => next('checking', { type: 'healthy' })).toThrow(Failed);
    expect(() => next('waiting', { type: 'refuse' })).toThrow(Failed);
  });

  test('every move is saved with its reason', async () => {
    const saved: string[] = [];
    const p = new Progress(0, Effect.succeed(0), (x) => Effect.sync(() => void saved.push(x.state)));
    await Effect.runPromise(p.send({ type: 'heavy' }, 'a check runs'));
    await Effect.runPromise(p.send({ type: 'gaveUp' }, 'still'));
    expect(saved).toEqual(['waiting', 'postponed']);
    expect(p.steps.at(-1)).toMatchObject({ state: 'postponed', why: 'still' });
  });
});

describe('HeavyWork', () => {
  test('agentlab job units (not its own) and low memory each count', async () => {
    const safe = safeOver({
      units: ['agentlab-host-agent.service', 'docker-abc.scope', 'agentlab-job-9-1.service', 'run-u42.service'],
      self: 'agentlab-job-9-1.service',
      meminfo: 'MemTotal: 1000 kB\nMemAvailable: 50 kB\n',
    });
    expect(await Effect.runPromise(safe.heavyWork)).toEqual([
      'agentlab jobs run-u42.service',
      'only 5% of memory available (under 10%)',
    ]);
  });

  test('a quiet host has none; memory pressure alone is heavy', async () => {
    const safe = safeOver({ units: ['agentlab-host-agent.service', 'docker-abc.scope'] });
    expect(await Effect.runPromise(safe.heavyWork)).toEqual([]);
    expect(memoryShort('some avg10=31.20 avg60=4\nfull avg10=1\n', IDLE.meminfo)).toBe(
      'memory pressure 31.2% (over 20%)',
    );
  });

  test('its own unit is read from /proc/self/cgroup', () => {
    expect(ownUnit('0::/agentlab.slice/agentlab-job-update-1.service\n')).toBe('agentlab-job-update-1.service');
    expect(ownUnit('0::/user.slice/user-0.slice/session-1.scope\n')).toBe('session-1.scope');
    expect(ownUnit('')).toBe('');
  });
});

describe('Guard', () => {
  test('by hand, heavy work refuses; --force deploys anyway', async () => {
    const safe = safeOver({ units: ['agentlab-convert-pool.service'] });
    expect(await Effect.runPromise(safe.guard(fresh(), { scheduled: false, force: false }))).toBe('refused');
    expect(await Effect.runPromise(safe.guard(fresh(), { scheduled: false, force: true }))).toBe('deploying');
  });

  test('a running storage scan neither refuses nor holds an update; the deploy stops it', async () => {
    const stopped: string[][] = [];
    const safe = safeOver(
      { units: ['agentlab-watch-scan.service'] },
      {
        run: fakeRun(() => undefined, stopped),
        sleep: () => Effect.die(new Error('must not wait')),
      },
    );
    expect(await Effect.runPromise(safe.heavyWork)).toEqual([]);
    const by = fresh();
    expect(await Effect.runPromise(safe.guard(by, { scheduled: false, force: false }))).toBe('deploying');
    expect(by.steps.map((s) => s.state)).toEqual(['checking', 'deploying']);
    const timed = fresh();
    expect(await Effect.runPromise(safe.guard(timed, { scheduled: true, force: false }))).toBe('deploying');
    expect(timed.steps.map((s) => s.state)).toEqual(['checking', 'deploying']);
    expect(stopped).toEqual([
      ['systemctl', 'stop', 'agentlab-watch-scan'],
      ['systemctl', 'stop', 'agentlab-watch-scan'],
    ]);
  });

  test('no scan running: nothing is stopped', async () => {
    const ran: string[][] = [];
    const safe = safeOver({}, { run: fakeRun(() => undefined, ran) });
    expect(await Effect.runPromise(safe.guard(fresh(), { scheduled: false, force: false }))).toBe('deploying');
    expect(ran).toEqual([]);
  });

  test('a disk conversion still holds the update while a scan runs', async () => {
    const ran: string[][] = [];
    const safe = safeOver(
      { units: ['agentlab-watch-scan.service', 'agentlab-convert-pool.service'] },
      { run: fakeRun(() => undefined, ran) },
    );
    expect(await Effect.runPromise(safe.guard(fresh(), { scheduled: false, force: false }))).toBe('refused');
    expect(ran).toEqual([]);
  });

  test('scheduled, it waits for the heavy work to end', async () => {
    let looks = 0;
    const slept: number[] = [];
    const safe = safeOver(
      { units: () => (looks++ < 2 ? ['agentlab-job-7-1.service'] : []) },
      {
        sleep: (s) => Effect.sync(() => void slept.push(s)),
        now: Effect.succeed(0),
      },
    );
    const p = fresh();
    expect(await Effect.runPromise(safe.guard(p, { scheduled: true, force: false }))).toBe('deploying');
    expect(slept).toEqual([HEAVY_EVERY_S, HEAVY_EVERY_S]);
    expect(p.steps.map((s) => s.state)).toEqual(['checking', 'waiting', 'deploying']);
  });

  test('scheduled, still heavy at the end of the wait: postponed to the next run', async () => {
    let t = 0;
    const safe = safeOver(
      { units: ['agentlab-convert-pool.service'] },
      {
        sleep: (s) => Effect.sync(() => void (t += s)),
        now: Effect.sync(() => t),
      },
    );
    expect(await Effect.runPromise(safe.guard(fresh(), { scheduled: true, force: false }))).toBe('postponed');
    expect(t).toBeGreaterThanOrEqual(HEAVY_WAIT_S);
  });
});

describe('Releases', () => {
  test('markGood links the current release and clears a hold on another one', async () => {
    const safe = safeOver();
    release('a-none');
    symlinkSync('a-none', join(dir, 'current'));
    writeFileSync(join(dir, 'held'), 'b-none\n');
    expect(await Effect.runPromise(safe.goodRelease)).toBeNull();
    expect(await Effect.runPromise(safe.markGood)).toBe('a-none');
    expect(readlinkSync(join(dir, 'good'))).toBe('a-none');
    expect(await Effect.runPromise(safe.goodRelease)).toBe('a-none');
    expect(existsSync(join(dir, 'held'))).toBe(false);
  });

  test('a rollback goes to the last good release, else the one the update started from, never the failed one', async () => {
    const safe = safeOver();
    release('good-none');
    release('from-none');
    release('bad-none');
    symlinkSync('bad-none', join(dir, 'current'));
    expect(await Effect.runPromise(safe.rollbackTarget())).toBeNull();
    expect(await Effect.runPromise(safe.rollbackTarget('from-none'))).toBe('from-none');
    expect(await Effect.runPromise(safe.rollbackTarget('bad-none'))).toBeNull();
    symlinkSync('good-none', join(dir, 'good'));
    expect(await Effect.runPromise(safe.rollbackTarget('from-none'))).toBe('good-none');
  });

  test('rollBack re-links current, holds the failed release and applies the good one', async () => {
    const safe = safeOver();
    release('good-none');
    release('bad-none');
    symlinkSync('bad-none', join(dir, 'current'));
    symlinkSync('good-none', join(dir, 'good'));
    const applied: string[] = [];
    safe.rollbackRun.apply = (name, config) => {
      applied.push(`${name} ${config}`);
      return Effect.succeed([0, '']);
    };
    expect(await Effect.runPromise(safe.rollBack('/etc/agentlab/cluster.toml'))).toEqual({
      to: 'good-none',
      error: '',
    });
    expect(readlinkSync(join(dir, 'current'))).toBe('good-none');
    expect(readFileSync(join(dir, 'held'), 'utf8')).toBe('bad-none\n');
    expect(await Effect.runPromise(safe.heldRelease)).toBe('bad-none');
    expect(applied).toEqual(['good-none /etc/agentlab/cluster.toml']);
  });

  test('nothing to go back to: rollBack says so and changes nothing', async () => {
    const safe = safeOver();
    release('only-none');
    symlinkSync('only-none', join(dir, 'current'));
    expect(await Effect.runPromise(safe.rollBack('/c.toml'))).toEqual({
      to: '',
      error: 'no earlier healthy release to go back to',
    });
    expect(readlinkSync(join(dir, 'current'))).toBe('only-none');
  });

  test('a release built for mounts is restarted onto first, before its apply; one from before is applied alone', async () => {
    const safe = safeOver();
    release('good-none');
    release('bad-none');
    symlinkSync('bad-none', join(dir, 'current'));
    symlinkSync('good-none', join(dir, 'good'));
    const ran: string[] = [];
    safe.rollbackRun.apply = (name) => {
      ran.push(`apply ${name}`);
      return Effect.succeed([0, '']);
    };
    safe.rollbackRun.reload = (name) => {
      ran.push(`reload ${name}`);
      return Effect.succeed([0, '']);
    };
    expect((await Effect.runPromise(safe.rollBack('/c.toml'))).to).toBe('good-none');
    expect(ran).toEqual(['apply good-none']); // built before mounts: no .layout
    rmSync(join(dir, 'current'));
    symlinkSync('bad-none', join(dir, 'current'));
    writeFileSync(join(dir, 'good-none', '.layout'), '2\n');
    ran.length = 0;
    expect(await Effect.runPromise(safe.rollBack('/c.toml'))).toEqual({ to: 'good-none', error: '' });
    expect(ran).toEqual(['reload good-none', 'apply good-none']);
  });

  test("a rollback's commands run under the lock this update holds, whichever process of it they start from", async () => {
    release('good-none');
    const seen: (string | undefined)[] = [];
    const safe = safeOver(
      {},
      {
        run: (_cmd, opts) => {
          seen.push(opts?.env?.[LOCK_HOLDER_ENV]);
          return Effect.succeed([0, '']);
        },
      },
    );
    await Effect.runPromise(safe.rollbackRun.command('good-none', 'reload', '/c.toml'));
    await Effect.runPromise(safe.rollbackRun.apply('good-none', '/c.toml'));
    const holder = String((await Effect.runPromise(utilWith().lockPid())) || process.pid);
    expect(seen).toEqual([holder, holder]);
  });

  test('a failed apply of the good release is reported', async () => {
    const safe = safeOver();
    release('good-none');
    release('bad-none');
    symlinkSync('bad-none', join(dir, 'current'));
    symlinkSync('good-none', join(dir, 'good'));
    safe.rollbackRun.apply = () => Effect.succeed([3, '']);
    expect(await Effect.runPromise(safe.rollBack('/c.toml'))).toEqual({
      to: 'good-none',
      error: 'apply of good-none failed (exit 3)',
    });
  });
});

describe('Services', () => {
  // the host as servicesDown reads it: units and containers started at `started` (seconds), all up; `now` is the clock
  function up(started: number | null, now: number) {
    const waits: number[] = [];
    const util: Partial<UtilApi> = {
      run: fakeRun((cmd) => {
        if (cmd[1] === 'show') return [0, started === null ? '' : `@${started}\n`];
        if (cmd[1] === 'inspect') {
          const at = started === null ? '0001-01-01T00:00:00Z' : new Date(started * 1000).toISOString();
          return [
            0,
            cmd
              .slice(4)
              .map(() => at)
              .join('\n'),
          ];
        }
        return undefined;
      }),
      now: Effect.succeed(now),
      sleep: (s) => Effect.sync(() => void waits.push(s)),
    };
    const stacks = stacksOver(utilWith(util));
    const safe = updatesWith({
      releases: dir,
      util,
      render: stacks.render,
      deploy: { containers: (_cfg, stack) => Effect.succeed([`c-${stack}`]) },
      health: { serviceState: () => Effect.succeed(['healthy', ''] as const) as never },
    }).safe;
    return { waits, safe };
  }

  test('a service restarted 4 s ago is waited for until it has been up 10 s; long-running ones are not', async () => {
    const cfg = resolve();
    const recent = up(1000, 1004);
    expect(await Effect.runPromise(recent.safe.servicesDown(cfg))).toBe('');
    expect(recent.waits).toEqual([SETTLE_S - 4]);
    const old = up(1000, 5000);
    expect(await Effect.runPromise(old.safe.servicesDown(cfg))).toBe('');
    expect(old.waits).toEqual([]);
  });

  test('a container an in-place restart already saw stay up is not waited for', async () => {
    const { safe, waits } = up(1000, 1004);
    expect(await Effect.runPromise(safe.servicesDown(resolve(), ['c-agentlab-core', 'c-agentlab-docket']))).toBe('');
    expect(waits).toEqual([SETTLE_S - 4]); // the host units started at the same moment: they are still waited for
  });

  test('when no start time can be read, the whole wait, as before', async () => {
    const { safe, waits } = up(null, 5000);
    expect(await Effect.runPromise(safe.servicesDown(resolve()))).toBe('');
    expect(waits).toEqual([SETTLE_S]);
  });
});
