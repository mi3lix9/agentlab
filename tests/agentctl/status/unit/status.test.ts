// What the TypeScript port adds to status and doctor: the dependency upgrades' line and held packages, the host
// queue's failed jobs, and the Python Docket's leftovers in agents' homes.
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { JobView } from '@agentlab/core';
import { CHECKS, pinned } from '@agentlab/platform/releases/held';
import { type Budget, type Disk, diskOf, summarize } from '@agentlab/core/storage';
import type { Cluster } from '#agentctl/src/core/config.ts';
import { deps, DepsService } from '#agentctl/src/features/deps/index.ts';
import { UpdatesRecordsService } from '#agentctl/src/features/updates/index.ts';
import { type Check, Checks, StacksPinsService } from '#agentctl/src/features/stacks/index.ts';
import { agentLine, budgetLine, containerState, headline } from '#agentctl/src/features/status/utils/status.ts';
import * as util from '#agentctl/src/core/util.ts';
import { OUT } from '#agentctl/src/core/util.ts';
import { doctorWith } from '#tests/agentctl/support/doctor-with.ts';
import { statusWith } from '#tests/agentctl/support/status-parts.ts';
import { byId, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';
import { disksWith } from '#tests/agentctl/support/storage.ts';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 3, 12);

let tmp: string;
let done: () => void;
let cfg: Cluster;

beforeEach(() => {
  [tmp, done] = tempDir();
  cfg = resolve(undefined, { cluster__data: tmp });
  for (const a of cfg.agents) a.path = `${tmp}/agents/${a.id}`;
  quiet();
});

afterEach(() => {
  mock.restore();
  done();
  quiet();
});

const readDeps = (c: Cluster) =>
  Effect.runSync(DepsService.make(utilWith(), StacksPinsService.make(utilWith())).read(c));

function writeDeps(statusJson: unknown, held: unknown): void {
  mkdirSync(deps.dir(cfg), { recursive: true });
  if (statusJson !== undefined) writeFileSync(`${deps.dir(cfg)}/status.json`, JSON.stringify(statusJson));
  if (held !== undefined) writeFileSync(`${deps.dir(cfg)}/held.json`, JSON.stringify(held));
}

function job(title: string, state: JobView['state'], failedReason: string | null = null): JobView {
  return {
    queue: 'host',
    id: title,
    name: title,
    title,
    state,
    attempt: 1,
    attempts: 3,
    nextTryAt: null,
    failedReason,
    progress: null,
    createdAt: NOW,
    finishedAt: null,
  };
}

describe('Unhealthy', () => {
  const info = (status: string, outputs: string[]) => ({
    Status: 'running',
    Health: { Status: status, Log: outputs.map((Output) => ({ Output })) },
  });

  test('an unhealthy container says what its last health check printed, on one line', () => {
    const got = containerState(info('unhealthy', ['old', 'curl: (28) Operation timed out\nafter 5001 ms']), 'c1');
    expect(got).toMatchObject({
      state: 'running',
      health: 'unhealthy',
      why: 'curl: (28) Operation timed out after 5001 ms',
    });
  });

  test('a healthy or starting container has no reason', () => {
    expect(containerState(info('healthy', ['ok']), 'c1')).not.toHaveProperty('why');
    expect(containerState(info('unhealthy', []), 'c1')).not.toHaveProperty('why');
  });

  test('the status line of an unhealthy agent carries the reason under it', () => {
    const agent = {
      ...containerState(info('unhealthy', ['no answer']), 'c1'),
      id: 'sara',
      owner: 'sara@example.com',
      memory_limit: '8g',
      disk_used_gib: 1,
      disk_size_gib: 10,
      disk_fs: 'btrfs',
      stored_gib: 1,
    };
    expect(agentLine(agent)).toContain('running unhealthy');
    expect(agentLine(agent).split('\n')[1]).toBe('    unhealthy: no answer');
    expect(agentLine({ ...agent, health: 'healthy', why: '' })).not.toContain('\n');
  });
});

describe('Headline', () => {
  test('a published hub on the short tailnet name, the full one beside it; HTTPS stays on its own name', () => {
    expect(headline(cfg)).toBe('test  https://agents.example.com  hub https://agents-hub.example.com');
    const one = { ...cfg, domain: 'box.tail1234.ts.net', short_host: 'box', hub: { ...cfg.hub, publish: 7190 } };
    expect(headline(one)).toBe('test  hub http://box:7190  (full name http://box.tail1234.ts.net:7190)');
    expect(headline({ ...one, short_host: '' })).toBe('test  hub http://box.tail1234.ts.net:7190');
  });
});

describe('Dependencies', () => {
  test('the line says what the last run did and what is held back', () => {
    expect(deps.line(readDeps(cfg))).toBe('not checked yet');
    writeDeps({ at: NOW, upgraded: [] }, undefined);
    expect(deps.line(readDeps(cfg))).toBe('up to date (tested on this machine)');
    writeDeps({ at: NOW, upgraded: ['npm:zod', 'npm:jose', 'bun:bun'] }, undefined);
    expect(deps.line(readDeps(cfg))).toMatch(/^3 upgraded on 2026-12-0\d \(tested on this machine\)$/);
    writeDeps(undefined, { 'npm:zod': { version: '99.0.0', check: 'test', at: NOW, checks: CHECKS } });
    expect(deps.line(readDeps(cfg))).toMatch(
      /^3 upgraded on 2026-12-0\d \(tested on this machine\); held: zod@99\.0\.0 \(test\)$/,
    );
  });

  test('a hold on a version this release already has, or from older checks, is not held', () => {
    const zod = pinned(util.REPO).get('zod') ?? '';
    writeDeps(
      { at: NOW, upgraded: [] },
      {
        'npm:zod': { version: zod, check: 'test', at: NOW, checks: CHECKS },
        'npm:jose': { version: '99.0.0', check: 'test', at: NOW, checks: CHECKS - 1 },
      },
    );
    expect(deps.line(readDeps(cfg))).toBe('up to date (tested on this machine)');
  });

  test('doctor: nothing held is ok; held a while is a note, held two weeks a warning', async () => {
    const { safeguards } = doctorWith();
    writeDeps({ at: NOW, upgraded: [] }, undefined);
    let c = new Checks();
    await Effect.runPromise(safeguards.dependencies(cfg, c, NOW));
    expect(c.items.map((i) => [i.id, i.ok, i.message])).toEqual([
      ['dependencies', true, 'dependencies: up to date (tested on this machine)'],
    ]);
    writeDeps(undefined, {
      'npm:zod': { version: '99.0.0', check: 'bun test', at: NOW - 3 * DAY, checks: CHECKS },
      'valkey:valkey': {
        version: '9.1.0',
        check: 'queue smoke test',
        at: NOW - deps.HELD_WARN_DAYS * DAY,
        checks: CHECKS,
      },
    });
    c = new Checks();
    await Effect.runPromise(safeguards.dependencies(cfg, c, NOW));
    const items = Object.fromEntries(c.items.map((i) => [i.id, i]));
    expect(items['dependency-npm:zod']?.severity).toBe('info');
    expect(items['dependency-npm:zod']?.message).toBe('zod 99.0.0 held back for 3 days: it fails bun test');
    expect(items['dependency-valkey:valkey']?.severity).toBe('warning');
    expect(items['dependency-valkey:valkey']?.fix).toContain('deps-upgrade job');
  });
});

describe('HostQueue', () => {
  test('a queue that does not answer is a warning', async () => {
    const { stacks } = doctorWith({ queues: { hostJobs: () => Effect.succeed(null) } });
    const c = new Checks();
    await Effect.runPromise(stacks.hostQueue(c));
    expect(c.items.map((i) => [i.id, i.ok, i.severity])).toEqual([['host-queue', false, 'warning']]);
  });

  test('failed jobs are named with their reason; running ones are not', async () => {
    let jobs = [job('Back up the databases', 'failed', 'disk full'), job('Upgrade dependencies', 'active')];
    const { stacks } = doctorWith({ queues: { hostJobs: () => Effect.succeed(jobs) } });
    let c = new Checks();
    await Effect.runPromise(stacks.hostQueue(c));
    expect(c.items[0]?.message).toBe('host jobs failed: Back up the databases (disk full)');
    expect(c.items[0]?.severity).toBe('warning');
    jobs = [job('Upgrade dependencies', 'active')];
    c = new Checks();
    await Effect.runPromise(stacks.hostQueue(c));
    expect(c.items.map((i) => [i.id, i.ok])).toEqual([['host-jobs', true]]);
  });
});

describe('OldDocket', () => {
  test("the Python Docket's files are listed per agent, and only where they are", async () => {
    const sara = `${tmp}/agents/sara/home`;
    mkdirSync(`${sara}/.local/state/agent/docket`, { recursive: true });
    mkdirSync(`${sara}/.config/agent`, { recursive: true });
    writeFileSync(`${sara}/.config/agent/linear-key`, 'lin_api_x');
    writeFileSync(`${sara}/.config/agent/bridge-key`, 'kept'); // not Docket's
    mkdirSync(`${tmp}/agents/omar/home`, { recursive: true });
    expect(await Effect.runPromise(statusWith().collect.oldDocket(cfg))).toEqual([
      { agent: 'sara', paths: [`${sara}/.local/state/agent/docket`, `${sara}/.config/agent/linear-key`] },
    ]);
  });

  test('status shows the dependencies line, failed host jobs and the old Docket files', async () => {
    mkdirSync(`${tmp}/agents/sara/home/.config/agent`, { recursive: true });
    writeFileSync(`${tmp}/agents/sara/home/.config/agent/docket.json`, '{}');
    writeDeps({ at: NOW, upgraded: [] }, undefined);
    const { command } = statusWith({
      util: { isRoot: Effect.succeed(true) },
      collect: { collect: () => Effect.succeed({ core: {}, agents: [], companions: [] }) },
      convert: { lines: () => Effect.succeed(new Map()) },
      disks: disksWith(utilWith()),
      records: UpdatesRecordsService.make(utilWith()),
      deps: DepsService.make(utilWith(), StacksPinsService.make(utilWith())),
      companionState: { summary: () => Effect.succeed([]) },
      queues: { hostJobs: () => Effect.succeed([job('Back up the databases', 'failed', 'disk full')]) },
    });
    const s = await Effect.runPromise(command.show(cfg));
    expect(s.dependencies?.line).toBe('up to date (tested on this machine)');
    expect(s.jobs?.map((j) => j.title)).toEqual(['Back up the databases']);
    expect(s.old_docket).toEqual([{ agent: 'sara', paths: [`${tmp}/agents/sara/home/.config/agent/docket.json`] }]);
    const said = OUT.messages.join('\n');
    expect(said).toContain('dependencies: up to date');
    expect(said).toContain('job failed: Back up the databases: disk full');
    expect(said).toContain(`sara: old Docket files, safe to delete: ${tmp}/agents/sara/home/.config/agent/docket.json`);
  });
});

describe('ServerStall', () => {
  const stalled = (at: number) => {
    mkdirSync(`${tmp}/hub/watch`, { recursive: true });
    writeFileSync(
      `${tmp}/hub/watch/stall.json`,
      JSON.stringify({
        at,
        stalled: true,
        numbers: ['1 agentlab process frozen in uninterruptible I/O for up to 4 min'],
      }),
    );
  };

  test('status says the server is stalling, with the numbers, while the watcher says so', async () => {
    stalled(Date.now());
    const { command } = statusWith({
      util: { isRoot: Effect.succeed(true) },
      collect: { collect: () => Effect.succeed({ core: {}, agents: [], companions: [] }) },
      convert: { lines: () => Effect.succeed(new Map()) },
      disks: disksWith(utilWith()),
      records: UpdatesRecordsService.make(utilWith()),
      deps: DepsService.make(utilWith(), StacksPinsService.make(utilWith())),
      companionState: { summary: () => Effect.succeed([]) },
      queues: { hostJobs: () => Effect.succeed([]) },
    });
    const s = await Effect.runPromise(command.show(cfg));
    expect(s.stall).toStartWith('The server is stalling: ');
    expect(s.stall).toContain('contact the provider');
    expect(OUT.messages.join('\n')).toContain('frozen in uninterruptible I/O for up to 4 min');
  });

  test('doctor warns of it, and passes once the verdict is old', async () => {
    const { host } = doctorWith({
      util: { loadObject: () => Effect.succeed({ at: Date.now(), stalled: true, numbers: ['x'] }) },
    });
    const c = new Checks();
    await Effect.runPromise(host.hostChecks(cfg, c)).catch(() => undefined);
    const item = c.items.find((i) => i.id === 'server-stall');
    expect(item).toMatchObject({ ok: false, severity: 'warning' });
    expect(item?.fix).toContain('A reboot clears frozen processes');
    const old = doctorWith({ util: { loadObject: () => Effect.succeed({ at: 1, stalled: true, numbers: [] }) } });
    const d = new Checks();
    await Effect.runPromise(old.host.hostChecks(cfg, d)).catch(() => undefined);
    expect(d.items.find((i) => i.id === 'server-stall')?.ok).toBe(true);
  });
});

describe('Budget', () => {
  const GB = 1e9;
  const measured = (pool: number, buildCache = 0, wsl: Disk | null = null): Budget =>
    summarize(100 * GB, { pool: pool * GB, images: 8 * GB, 'build-cache': buildCache * GB, logs: GB }, NOW / 1000, wsl);
  async function checks(b: Budget): Promise<Record<string, Check>> {
    const { storage } = doctorWith({
      util: { isRoot: Effect.succeed(true) },
      probe: { budget: () => Effect.succeed(b) },
    });
    const c = new Checks();
    await Effect.runPromise(storage.budget(cfg, c));
    return byId(c.items);
  }

  test('doctor shows the pool against the budget with its parts, the images outside it apart, ok below 80%', async () => {
    const got = await checks(measured(40));
    expect(got['budget']?.ok).toBe(true);
    expect(got['budget']?.message).toBe(
      "disk budget (the agents' pool): 40 GB of 100 GB (40%): agents 40 GB; " +
        'also docker images (outside the pool) 8.0 GB, logs (outside the pool) 1.0 GB',
    );
    expect(got['budget-wsl']).toBeUndefined(); // off WSL
  });

  test('doctor warns from 80% and fails from 95%, of the pool and of the WSL disk each', async () => {
    expect((await checks(measured(80)))['budget']?.severity).toBe('warning');
    const full = await checks(measured(95));
    expect(full['budget']?.severity).toBe('error');
    expect(full['budget']?.fix).toContain('new builds and heavy jobs are refused');
    const wsl = await checks(measured(40, 0, diskOf(120 * GB, 3 * GB)));
    expect(wsl['budget']?.ok).toBe(true);
    expect(wsl['budget-wsl']).toMatchObject({
      severity: 'error',
      message: 'WSL disk: 3.0 GB free of 120 GB (97.5% full)',
    });
  });

  test('doctor warns for a part past its share of the pool', async () => {
    const got = await checks(measured(10, 9));
    expect(got['budget']?.ok).toBe(true);
    expect(got['budget-build-cache']?.severity).toBe('warning');
    expect(got['budget-build-cache']?.message).toBe('Build cache: 9.0 GB, past its share of 8.0 GB');
  });

  test('doctor without root says it was not checked, and measures nothing', async () => {
    const measure = mock((): Effect.Effect<Budget> => Effect.succeed(measured(0)));
    const { storage } = doctorWith({ util: { isRoot: Effect.succeed(false) }, probe: { budget: measure } });
    const c = new Checks();
    await Effect.runPromise(storage.budget(cfg, c));
    expect(byId(c.items)['budget']?.message).toStartWith('not checked without root');
    expect(measure).not.toHaveBeenCalled();
  });

  test('status reads the watcher’s last measurement, and says when there is none', () => {
    const disks = disksWith(utilWith());
    expect(Effect.runSync(disks.budget(cfg))).toBeNull();
    mkdirSync(`${tmp}/hub/watch`, { recursive: true });
    writeFileSync(`${tmp}/hub/watch/usage.json`, JSON.stringify({ budget: measured(95) }));
    const b = Effect.runSync(disks.budget(cfg));
    expect(b?.level).toBe('block');
    expect(budgetLine(b as Budget, NOW / 1000 + 240)).toBe(
      '95 GB of 100 GB (95%, new builds and heavy jobs paused), measured 4 min ago; past their share: agents',
    );
    expect(budgetLine(measured(10, 9, diskOf(120 * GB, 20 * GB)), NOW / 1000)).toBe(
      '19 GB of 100 GB (19%); WSL disk 20 GB free of 120 GB, nearly full, measured 0 min ago; past their share: ' +
        'build cache',
    );
  });
});
