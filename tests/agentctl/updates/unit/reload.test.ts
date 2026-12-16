// Code deploys in place: each service's key in a release, the restarts a new release needs, and what a failed one leaves.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseStatus } from '#agentctl/src/features/updates/utils/agentreload.ts';
import { units } from '#agentctl/src/features/updates/utils/reload.ts';
import { Failed, OUT, Plan, REPO, TimeoutExpired, type UtilApi } from '#agentctl/src/core/util.ts';
import { importedFiles } from '@agentlab/platform/imports';
import { BASE, ONE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { stacksOver, updatesWith } from '#tests/agentctl/support/update-parts.ts';

let dir = '';
let done: () => void = () => undefined;
let now = 1000;
const deployed = new Set<string>(); // the stacks this run recreated

const ENTRY = 'apps/backend/src/entry';

// A release folder of a small workspace: the backend's entries for the gate, hub, docket and channels, the gate and the
// hub over one shared package; `mounted` writes its marker.
function release(name: string, edits: Record<string, string> = {}, layout: number | null = 2): void {
  const files: Record<string, string> = {
    'package.json': '{"workspaces":["apps/*","packages/*"]}',
    'bun.lock': 'lock',
    'bunfig.toml': '',
    'packages/log/package.json': '{"name":"@agentlab/log"}',
    'packages/log/src/index.ts': 'log();',
    'apps/backend/package.json': '{"name":"@agentlab/backend","dependencies":{"@agentlab/log":"workspace:*"}}',
    [`${ENTRY}/gate.ts`]: `import '@agentlab/log';\ngate();`,
    [`${ENTRY}/hub.ts`]: `import '@agentlab/log';\nhub();`,
    [`${ENTRY}/docket.ts`]: `import '../docket/store.ts';\ndocket();`,
    'apps/backend/src/docket/store.ts': 'store();',
    [`${ENTRY}/channels.ts`]: 'channels();',
    [`${ENTRY}/host.ts`]: `import '../features/jobs/worker.ts';\nhost();`,
    'apps/backend/src/features/jobs/worker.ts': `new Worker(new URL('../deps/upgrade.ts', import.meta.url));`,
    'apps/backend/src/features/deps/upgrade.ts': 'upgrade();',
    ...edits,
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, rel, '..'), { recursive: true });
    writeFileSync(join(dir, name, rel), text);
  }
  if (layout !== null) writeFileSync(join(dir, name, '.layout'), `${layout}\n`);
}

function switchTo(name: string): void {
  rmSync(join(dir, 'current'), { force: true });
  symlinkSync(name, join(dir, 'current'));
}

interface Calls {
  restarted: string[][];
  systemctl: string[][];
  containers: string[]; // the agent containers restarted whole, after a program would not stop
  execTimeouts: number[]; // the time each docker exec into an agent was given
}

// `run` over `base`, but a docker exec into one of the `frozen` agents never answers (it times out), and the time each
// exec was given is kept: every one is bounded.
function frozenRun(frozen: string[] | undefined, calls: Calls, base: UtilApi['run']): UtilApi['run'] {
  return (cmd, opts) => {
    if (cmd[1] !== 'exec') return base(cmd, opts);
    calls.execTimeouts.push(opts?.timeout ?? 600);
    if (frozen?.some((a) => cmd[2]?.includes(`agent-${a}-`)))
      return Effect.fail(new TimeoutExpired(`${cmd.join(' ')} timed out`));
    return base(cmd, opts);
  };
}

// The host as reload reads it: running containers per stack service, their health, and the restarts asked of Docker.
// `hung`: agents whose supervisor never answers a restart; `busy`: agents with a T3 turn running.
function docker(
  opts: {
    unhealthy?: string[];
    down?: string[];
    unmounted?: string[];
    running?: string[];
    stopped?: boolean;
    hung?: string[];
    busy?: string[];
    failsAfterRestart?: boolean; // the programs of a restarted container do not come up
    frozen?: string[]; // agents a docker exec into never answers
  } = {},
) {
  const calls: Calls = { restarted: [], systemctl: [], containers: [], execTimeouts: [] };
  const state = JSON.stringify({ Running: true, Restarting: false, StartedAt: 't', Health: { Status: 'healthy' } });
  const util: Partial<UtilApi> = {
    run: frozenRun(
      opts.frozen,
      calls,
      fakeRun((cmd) => {
        if (cmd[1] === 'exec' && cmd.includes('status')) {
          // an agent's supervisor: its programs run for 10 s, but those on demand that are not in `running`
          const names = cmd.slice(cmd.indexOf('status') + 1);
          const lines = names.map((n) =>
            n === 'code-mode' && !opts.running?.includes(n)
              ? `${n} STOPPED Dec 08 05:14 PM`
              : opts.failsAfterRestart && calls.containers.some((c) => cmd[2] === c)
                ? `${n} FATAL Exited too quickly`
                : `${n} RUNNING pid 9, uptime 0:00:10`,
          );
          return [0, lines.join('\n')];
        }
        if (cmd[0] === 'systemctl') {
          calls.systemctl.push(cmd);
          return [opts.stopped && cmd[1] === 'is-active' ? 3 : 0, ''];
        }
        if (cmd[1] === 'exec') return [0, ''];
        if (cmd[1] !== 'inspect') return [0, ''];
        if (cmd[3]?.includes('.Mounts'))
          return [0, opts.unmounted?.some((u) => cmd.at(-1)?.includes(u)) ? '/home ' : '/home /opt/agentlab/releases '];
        const bad = opts.unhealthy?.some((u) => cmd.at(-1)?.includes(u));
        return [0, bad ? state.replace('healthy', 'unhealthy') : state];
      }),
    ),
    runAsync: (cmd) => {
      calls.restarted.push(cmd.slice(2));
      if (cmd.includes('supervisorctl') && opts.hung?.some((a) => cmd[2]?.includes(`agent-${a}-`)))
        return Effect.fail(new TimeoutExpired(`${cmd.join(' ')} timed out`));
      if (cmd[1] === 'restart' && cmd[2] === '-t') calls.containers.push(cmd[4] ?? '');
      return Effect.succeed([0, '']);
    },
    now: Effect.sync(() => now),
    sleep: (s) =>
      Effect.sync(() => {
        now += s;
      }),
  };
  const deploy = {
    containers: (_cfg: unknown, stack: string, service?: string) =>
      Effect.succeed(opts.down?.includes(`${stack}/${service}`) ? [] : [`c-${stack}-${service ?? ''}`]),
    deployedThisRun: (stack: string) => Effect.succeed(deployed.has(stack)),
    agentBusy: (_cfg: unknown, agent: { id: string }) => Effect.succeed(opts.busy?.includes(agent.id) ?? false),
  };
  const parts = updatesWith({
    util,
    releases: dir,
    layout: stacksOver(utilWith(util)).layout,
    deploy,
  });
  return { calls, ...parts };
}

beforeEach(() => {
  quiet();
  [dir, done] = tempDir();
  now = 1000;
  deployed.clear();
});

afterEach(() => {
  deployed.clear();
  done();
});

function cfg(): ReturnType<typeof resolve> {
  const c = resolve(BASE);
  return { ...c, data: join(dir, 'data') };
}

describe('the key of a unit', () => {
  test('it moves with the files the unit runs and the lock, and with nothing else', async () => {
    release('a');
    release('b', { [`${ENTRY}/hub.ts`]: `import '@agentlab/log';\nhub(2);` });
    release('c', { 'apps/backend/src/docket/store.ts': 'store(2);' });
    release('d', { 'bun.lock': 'lock 2' });
    release('e', { 'apps/backend/src/docket/unread.ts': 'unread();' });
    release('f', { 'apps/backend/drizzle/docket/0001_init/migration.sql': 'create table t (id int);' });
    const { codekey } = docker();
    const key = (name: string, id: string, reads: string[] = []): Promise<string> =>
      Effect.runPromise(codekey.codeKey(join(dir, name), { id, entry: `${ENTRY}/${id}.ts`, reads }));
    expect(await key('b', 'hub')).not.toBe(await key('a', 'hub'));
    expect(await key('b', 'gate')).toBe(await key('a', 'gate'));
    expect(await key('c', 'docket')).not.toBe(await key('a', 'docket'));
    expect(await key('c', 'hub')).toBe(await key('a', 'hub'));
    for (const id of ['gate', 'hub']) expect(await key('d', id)).not.toBe(await key('a', id));
    // a file no entry imports is no change, a folder an entry reads is
    expect(await key('e', 'docket')).toBe(await key('a', 'docket'));
    const migrations = ['apps/backend/drizzle/docket'];
    expect(await key('f', 'docket', migrations)).not.toBe(await key('a', 'docket', migrations));
    expect(await key('f', 'docket')).toBe(await key('a', 'docket'));
  });

  test('the host units move with every file the host entry reaches, the worker and the program it starts included', async () => {
    release('a');
    release('b', {
      'apps/backend/src/features/jobs/worker.ts': `new Worker(new URL('../deps/upgrade.ts', import.meta.url));//`,
    });
    release('c', { 'apps/backend/src/features/deps/upgrade.ts': 'upgrade(2);' });
    release('d', { [`${ENTRY}/hub.ts`]: `import '@agentlab/log';\nhub(2);` });
    const { codekey } = docker();
    const key = (name: string): Promise<string> =>
      Effect.runPromise(codekey.codeKey(join(dir, name), { id: 'host', entry: `${ENTRY}/host.ts`, reads: [] }));
    expect(await key('b')).not.toBe(await key('a'));
    expect(await key('c')).not.toBe(await key('a'));
    expect(await key('d')).toBe(await key('a'));
  });

  test("the host entry's real files include the worker and the upgrade the watcher runs", () => {
    const files = importedFiles(REPO, ['apps/backend/src/entry/host.ts']);
    expect(files).toContain('apps/backend/src/features/jobs/utils/worker.ts');
    expect(files).toContain('apps/backend/src/features/deps/utils/upgrade.ts');
  });

  test("the services are the gate, the hub, Docket and each person's channels service", () => {
    expect(units(cfg()).map((u) => u.id)).toEqual(['gate', 'hub', 'docket']);
    const c = resolve(`${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\n`);
    expect(units(c).map((u) => u.id)).toEqual(['gate', 'hub', 'docket', 'channels-sara-example-com']);
  });

  test('the T3 frontend is one of them where the cluster serves it, restarted like the hub', () => {
    const served = resolve(ONE, { hub__publish: 7190 });
    const frontend = units(served).find((u) => u.id === 't3-frontend');
    expect([frontend?.stack, frontend?.service, frontend?.entry]).toEqual([
      'agentlab-core',
      't3-frontend',
      'apps/backend/src/entry/t3-frontend.ts',
    ]);
  });
});

describe('reload', () => {
  // the plan runs its commands through the fake host too: never the real systemd
  const go = (host: ReturnType<typeof docker>, c: ReturnType<typeof cfg>, dry = false) =>
    Effect.runPromise(host.reload.reload(c, new Plan(dry, host.util), dir));

  test('a new release restarts only the services its change reaches, side by side', async () => {
    release('a');
    switchTo('a');
    const first = docker();
    const c = cfg();
    expect((await go(first, c)).restarted).toEqual(['docket', 'gate', 'hub']);
    expect(first.calls.restarted.length).toBe(3);
    now = 1000;
    release('b', { [`${ENTRY}/hub.ts`]: `import '@agentlab/log';\nhub(2);` });
    switchTo('b');
    const host = docker();
    const out = await go(host, c);
    expect(out.restarted).toEqual(['hub']);
    expect(host.calls.restarted).toEqual([['c-agentlab-core-hub']]);
    expect(out.containers).toEqual(['c-agentlab-core-hub']);
    const recorded = await Effect.runPromise(host.reload.recorded(c));
    expect(recorded['hub']?.release).toBe('b');
    expect(recorded['gate']?.release).toBe('a');
  });

  test('a change to the watcher worker, or to the program it starts, restarts the host units; no other change does', async () => {
    const restarts = (calls: Calls): string[] =>
      calls.systemctl.filter((c) => c[1] === 'restart').map((c) => c.at(-1) ?? '');
    const worker = 'apps/backend/src/features/jobs/worker.ts';
    const upgrade = 'apps/backend/src/features/deps/upgrade.ts';
    const c = cfg();
    const step = async (name: string, edits: Record<string, string>): Promise<string[]> => {
      release(name, edits);
      switchTo(name);
      const host = docker();
      await go(host, c);
      return restarts(host.calls);
    };
    const units = ['agentlab-watch.service', 'agentlab-throttle.service'];
    expect(await step('a', {})).toEqual(units); // none recorded yet: the units may run an older release
    expect(await step('b', { 'README.md': 'docs' })).toEqual([]);
    expect(await step('c', { [`${ENTRY}/hub.ts`]: `import '@agentlab/log';\nhub(2);` })).toEqual([]);
    expect(await step('d', { [worker]: `new Worker(new URL('../deps/upgrade.ts', import.meta.url));//` })).toEqual(
      units,
    );
    expect(await step('e', { [upgrade]: 'upgrade(2);' })).toEqual(units);
    const recorded = await Effect.runPromise(docker().reload.recorded(c));
    expect(recorded['host']?.release).toBe('e');
  });

  test('a host unit that is not running is not started by a reload', async () => {
    release('a');
    switchTo('a');
    const host = docker({ stopped: true });
    await go(host, cfg());
    expect(host.calls.systemctl.filter((c) => c[1] === 'restart')).toEqual([]);
  });

  test('a release nothing of which a service runs changes restarts nothing', async () => {
    release('a');
    switchTo('a');
    const c = cfg();
    await go(docker(), c);
    release('b', { 'README.md': 'docs' });
    switchTo('b');
    const host = docker();
    expect((await go(host, c)).restarted).toEqual([]);
    expect(host.calls.restarted).toEqual([]);
  });

  test('a service whose container this run recreated started on the current release: it is recorded, not restarted', async () => {
    release('a');
    switchTo('a');
    const host = docker();
    deployed.add('agentlab-core');
    const out = await go(host, cfg());
    expect(out.recorded.sort()).toEqual(['gate', 'hub']);
    expect(out.restarted).toEqual(['docket']);
    expect(host.calls.restarted).toEqual([['c-agentlab-docket-docket']]);
  });

  test('a stopped service stays stopped and unrecorded', async () => {
    release('a');
    switchTo('a');
    const host = docker({ down: ['agentlab-docket/docket'] });
    const c = cfg();
    expect((await go(host, c)).restarted).toEqual(['gate', 'hub']);
    expect(host.calls.restarted.flat()).not.toContain('c-agentlab-docket-docket');
    expect((await Effect.runPromise(host.reload.recorded(c)))['docket']).toBeUndefined();
  });

  test('a service that does not come up healthy fails the reload after the others finished, and is restarted again next time', async () => {
    release('a');
    switchTo('a');
    const c = cfg();
    await go(docker(), c);
    release('b', { 'packages/log/src/index.ts': 'log(2);' });
    switchTo('b');
    const host = docker({ unhealthy: ['hub'] });
    const error = await go(host, c).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Failed);
    expect((error as Error).message).toContain('hub was unhealthy after 90 s');
    expect(host.calls.restarted.length).toBe(2); // the gate went too, and stayed up
    const recorded = await Effect.runPromise(host.reload.recorded(c));
    expect(recorded['gate']?.release).toBe('b');
    expect(recorded['hub']).toBeUndefined();
    // the release before is back: the hub, whose start is unknown, is restarted onto it; the gate is too, by its key
    switchTo('a');
    const back = docker();
    expect((await go(back, c)).restarted).toEqual(['gate', 'hub']);
    expect(back.calls.restarted.length).toBe(2);
  });

  test('a release built before mounts has nothing to restart in place', async () => {
    release('old', {}, null);
    switchTo('old');
    const host = docker();
    expect(await go(host, cfg())).toEqual({ host: [], restarted: [], recorded: [], containers: [], stuck: [] });
    expect(host.calls.restarted).toEqual([]);
  });

  test('a dry run says what would restart and restarts nothing', async () => {
    release('a');
    switchTo('a');
    const host = docker();
    await go(host, cfg(), true);
    expect(host.calls.restarted).toEqual([]);
    expect(OUT.changes.map((c) => c.change)).toContain('restart hub onto release a');
  });

  test('the releases some service still runs are listed for the launcher to keep', async () => {
    release('a');
    switchTo('a');
    const c = cfg();
    await go(docker(), c);
    release('b', { [`${ENTRY}/hub.ts`]: `import '@agentlab/log';\nhub(2);` });
    switchTo('b');
    await go(docker(), c);
    expect(readFileSync(join(dir, '.inuse'), 'utf8')).toBe('a\nb\n');
  });
});

// A release that also holds the agents' commands (layout 3): the Accounts app and one bundle each.
function agentRelease(name: string, edits: Record<string, string> = {}): void {
  release(
    name,
    {
      [`${ENTRY}/accounts.ts`]: 'accounts();',
      'bin/agent-worker': 'worker',
      'bin/agent-shim-sync': 'shim',
      'bin/docker-on-demand': 'proxy',
      ...edits,
    },
    3,
  );
}

describe('the agents', () => {
  const programs = (calls: Calls, agent: string): string[] =>
    calls.restarted
      .filter((r) => r[0] === `c-agentlab-agent-${agent}-agent`)
      .flatMap((r) => r.slice(r.indexOf('restart') + 1));

  const go = (host: ReturnType<typeof docker>, c: ReturnType<typeof cfg>) =>
    Effect.runPromise(host.reload.reload(c, new Plan(false, host.util), dir));

  async function first(c: ReturnType<typeof cfg>): Promise<void> {
    agentRelease('a');
    switchTo('a');
    await go(docker(), c);
    now = 1000;
  }

  test('a new release restarts only the supervisor programs whose files changed, in every agent, side by side', async () => {
    const c = cfg();
    await first(c);
    agentRelease('b', { 'bin/agent-worker': 'worker 2' });
    switchTo('b');
    const host = docker();
    const out = await go(host, c);
    expect(out.restarted).toEqual(['agent-omar', 'agent-sara']);
    expect(programs(host.calls, 'sara')).toEqual(['agent-worker']);
    expect(programs(host.calls, 'omar')).toEqual(['agent-worker']);
    expect(host.calls.restarted.some((r) => r.includes('c-agentlab-core-hub'))).toBe(false);
    const recorded = await Effect.runPromise(host.reload.recorded(c));
    expect(recorded['agent-sara/agent-worker']?.release).toBe('b');
    expect(recorded['agent-sara/accounts']?.release).toBe('a');
  });

  test('the Accounts app restarts when its files, or a package it uses, change; code mode only while it runs', async () => {
    const c = cfg();
    await first(c);
    agentRelease('b', { [`${ENTRY}/accounts.ts`]: 'accounts(2);' });
    switchTo('b');
    const host = docker();
    await go(host, c);
    expect(programs(host.calls, 'sara')).toEqual(['accounts']); // code-mode is stopped: it starts from the release when asked
    agentRelease('c', { [`${ENTRY}/accounts.ts`]: 'accounts(3);' });
    switchTo('c');
    const running = docker({ running: ['code-mode'] });
    await go(running, c);
    expect(programs(running.calls, 'sara')).toEqual(['accounts', 'code-mode']);
    // one restart each, asked together: a restart of several stops and starts them one after another
    const asked = running.calls.restarted.filter((r) => r[0] === 'c-agentlab-agent-sara-agent');
    expect(asked.map((r) => r.slice(r.indexOf('restart')))).toEqual([
      ['restart', 'accounts'],
      ['restart', 'code-mode'],
    ]);
  });

  test('an agent whose container does not mount the releases yet keeps its own code and is left for its own update', async () => {
    const c = cfg();
    await first(c);
    agentRelease('b', { 'bin/agent-worker': 'worker 2' });
    switchTo('b');
    const host = docker({ unmounted: ['agent-omar'] });
    const out = await go(host, c);
    expect(out.restarted).toEqual(['agent-sara']);
    expect(programs(host.calls, 'omar')).toEqual([]);
  });

  test('a release before the agents mount (layout 2) restarts services only', async () => {
    const c = cfg();
    release('a');
    switchTo('a');
    const host = docker();
    const out = await go(host, c);
    expect(out.restarted).toEqual(['docket', 'gate', 'hub']);
    expect(host.calls.restarted.some((r) => r.includes('supervisorctl'))).toBe(false);
  });

  test('an agent whose program would not stop has its container restarted, and the others are reloaded as usual', async () => {
    const c = cfg();
    await first(c);
    agentRelease('b', { 'bin/agent-worker': 'worker 2' });
    switchTo('b');
    const host = docker({ hung: ['omar'] });
    const out = await go(host, c);
    expect(out.restarted).toEqual(['agent-omar', 'agent-sara']);
    expect(out.stuck).toEqual([]);
    expect(host.calls.containers).toEqual(['c-agentlab-agent-omar-agent']);
    expect(programs(host.calls, 'sara')).toEqual(['agent-worker']);
    expect((await Effect.runPromise(host.reload.recorded(c)))['agent-omar/agent-worker']?.release).toBe('b');
  });

  test('a busy agent whose program would not stop keeps its container and its turn: it is left, named, and the others go on', async () => {
    const c = cfg();
    await first(c);
    agentRelease('b', { 'bin/agent-worker': 'worker 2' });
    switchTo('b');
    const host = docker({ hung: ['omar'], busy: ['omar'] });
    const out = await go(host, c);
    expect(out.restarted).toEqual(['agent-sara']);
    expect(host.calls.containers).toEqual([]);
    expect(out.stuck).toHaveLength(1);
    expect(out.stuck[0]).toMatchObject({ job: 'agent-omar', agent: 'omar', container: 'c-agentlab-agent-omar-agent' });
    expect(out.stuck[0]?.why).toContain('agent-worker would not stop');
    expect(out.stuck[0]?.why).toContain('a T3 turn is running');
    // still on the code it had: the next reload restarts it again; a second reload of this run leaves it be
    const recorded = await Effect.runPromise(host.reload.recorded(c));
    expect(recorded['agent-omar/agent-worker']?.release).toBe('a');
    expect(recorded['agent-sara/agent-worker']?.release).toBe('b');
    const again = docker({ hung: ['omar'], busy: ['omar'] });
    const second = await Effect.runPromise(host.reload.reload(c, new Plan(false, again.util), dir, ['agent-omar']));
    expect(second.stuck).toEqual([]);
    expect(programs(again.calls, 'omar')).toEqual([]);
  });

  test('an agent whose docker exec never answers is left as stuck, the others are reloaded, and every exec is bounded', async () => {
    const c = cfg();
    await first(c);
    agentRelease('b', { 'bin/agent-worker': 'worker 2' });
    switchTo('b');
    const host = docker({ frozen: ['omar'] });
    const out = await go(host, c);
    expect(out.restarted).toEqual(['agent-sara']);
    expect(out.stuck).toHaveLength(1);
    expect(out.stuck[0]).toMatchObject({ job: 'agent-omar', agent: 'omar' });
    expect(out.stuck[0]?.why).toContain('did not answer within 30 s');
    expect(host.calls.containers).toEqual([]); // not retried, nor its container restarted over a frozen exec
    expect(host.calls.execTimeouts.length).toBeGreaterThan(0);
    expect(Math.max(...host.calls.execTimeouts)).toBeLessThanOrEqual(30);
  });

  test('--resume restarts a busy agent whose programs would not stop, and says why', async () => {
    const c = cfg();
    await first(c);
    agentRelease('b', { 'bin/agent-worker': 'worker 2' });
    switchTo('b');
    const host = docker({ hung: ['omar'], busy: ['omar'] });
    const out = await Effect.runPromise(host.reload.reload(c, new Plan(false, host.util), dir, [], true));
    expect(out.stuck).toEqual([]);
    expect(out.restarted).toEqual(['agent-omar', 'agent-sara']);
    expect(host.calls.containers).toEqual(['c-agentlab-agent-omar-agent']);
    expect(OUT.messages.join('\n')).toContain('--resume: a T3 turn was running, T3 resumes it');
  });

  test('an agent whose container restart leaves its programs down is left too', async () => {
    const c = cfg();
    await first(c);
    agentRelease('b', { 'bin/agent-worker': 'worker 2' });
    switchTo('b');
    const host = docker({ hung: ['omar'], failsAfterRestart: true });
    const out = await go(host, c);
    expect(host.calls.containers).toEqual(['c-agentlab-agent-omar-agent']);
    expect(out.restarted).toEqual(['agent-sara']);
    expect(out.stuck[0]?.why).toContain('its container restarted, but agent-worker FATAL');
  });

  test('an agent recreated this run started on the release: recorded, not restarted', async () => {
    const c = cfg();
    agentRelease('a');
    switchTo('a');
    const host = docker();
    deployed.add('agentlab-agent-sara');
    const out = await go(host, c);
    expect(out.recorded).toEqual(['agent-sara']);
    expect(programs(host.calls, 'sara')).toEqual([]);
    expect(programs(host.calls, 'omar').length).toBeGreaterThan(0); // never recorded: its programs restart once
  });
});

test('supervisorctl status is read into states and uptimes', () => {
  const seen = parseStatus(
    'accounts RUNNING pid 29, uptime 1:02:03\ncode-mode STOPPED Dec 08 05:14 PM\nbad FATAL Exited too quickly',
  );
  expect(seen['accounts']).toEqual({ state: 'RUNNING', uptime: 3723 });
  expect(seen['code-mode']?.state).toBe('STOPPED');
  expect(seen['bad']?.state).toBe('FATAL');
});
