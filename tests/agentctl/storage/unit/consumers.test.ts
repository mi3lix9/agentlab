// What doctor, status and `agent remove` say about the disks: a person's disk that nobody uses, the filesystem each disk
// has and how its conversion goes, and what each agent stores. The disks, the conversion and the images are the other
// tests in this folder.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { closeSync, ftruncateSync, mkdirSync, openSync, writeFileSync, writeSync } from 'node:fs';
import * as config from '#agentctl/src/core/config.ts';
import type { AgentCfg, Cluster } from '#agentctl/src/core/config.ts';
import { OUT } from '#agentctl/src/core/util.ts';
import { AgentsCommand } from '#agentctl/src/features/agents/command.ts';
import type { Apply } from '#agentctl/src/features/apply/command.ts';
import { DepsService } from '#agentctl/src/features/deps/index.ts';
import type { NetworkApi, NetworkSetup } from '#agentctl/src/features/network/index.ts';
import { Checks, StacksPinsService, type StacksDeploy } from '#agentctl/src/features/stacks/index.ts';
import { StorageConvertService, StorageEventsService } from '#agentctl/src/features/storage/index.ts';
import { doctorWith } from '#tests/agentctl/support/doctor-with.ts';
import { quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { statusWith } from '#tests/agentctl/support/status-parts.ts';
import { disksWith, GIB, perPerson, saveProgress } from '#tests/agentctl/support/storage.ts';

let tmps: (() => void)[] = [];

function temp(): string {
  const [d, done] = tempDir();
  tmps.push(done);
  return d;
}

beforeEach(() => {
  quiet();
});

afterEach(() => {
  for (const done of tmps) done();
  tmps = [];
  quiet();
});

const mounted = { isMount: () => Effect.succeed(true) };

describe('doctor and `agent remove` on the disks of people', () => {
  let cfg: Cluster;

  beforeEach(() => {
    const tmp = temp();
    cfg = resolve(undefined, { storage__mode: 'per-person', storage__person_size: '60g' });
    cfg.data = tmp;
    mkdirSync(`${tmp}/disks`);
    for (const name of ['sara-example-com', 'alex-example-org']) {
      const fd = openSync(`${tmp}/disks/${name}.img`, 'w');
      ftruncateSync(fd, 60 * 2 ** 30); // sparse: 60 GiB to `ls`
      writeSync(fd, Buffer.alloc(2 ** 20, 'x'), 0, 2 ** 20, 0); // 1 MiB really written
      closeSync(fd);
    }
  });

  test('doctor warns of a disk no agent uses, and says how to remove it', async () => {
    const checks = new Checks();
    await Effect.runPromise(doctorWith({ util: mounted }).storage.storage(cfg, checks));
    const unused = checks.items.filter((c) => c.id.startsWith('storage-unused'));
    expect(unused.length).toBe(1);
    expect(unused[0]?.severity).toBe('warning');
    expect(unused[0]?.message).toContain('not used by any agent');
    expect(unused[0]?.fix).toContain('sudo agentctl disk remove alex-example-org');
    expect(unused[0]?.fix).toContain('agentlab never deletes a disk itself');
  });

  test("removing a person's last agent says their disk stays, and how to remove it", async () => {
    const sara = config.agent(cfg, 'sara');
    const util = utilWith();
    const agents = AgentsCommand.make(
      util,
      config.Config.make(util),
      {} as Apply,
      {} as StacksDeploy,
      {} as NetworkApi,
      {} as NetworkSetup,
      disksWith(util),
    );
    const lines = await Effect.runPromise(agents.personDisk(cfg, sara));
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain('keep the sara-example-com disk');
    expect(lines[0]).toContain(
      'sara@example.com has no other agent; remove it with `sudo agentctl disk remove sara-example-com`',
    );
    const two = { ...cfg, agents: [...cfg.agents, { ...sara, id: 'sara2' }] };
    const again = await Effect.runPromise(agents.personDisk(two, sara));
    expect(again.length).toBe(1);
    expect(again[0]).toContain('used by their other agents (sara2)');
  });
});

describe('status and doctor on the conversion', () => {
  test("status says each disk's filesystem as mounted, and when it became btrfs", async () => {
    const tmp = temp();
    const cfg = perPerson({}, tmp);
    const at = new Date(2026, 11, 1, 12).getTime() / 1000;
    saveProgress(cfg, 'omar-example-com', { state: 'done', at, why: '', data: 0, started: 0 });
    const omar = { owner: 'omar@example.com', storage_unit: '/p/omar' } as AgentCfg;
    let fs = 'btrfs';
    const util = utilWith();
    const { collect } = statusWith({
      util,
      disks: { mountFs: () => Effect.sync(() => fs) },
      convert: StorageConvertService.make(util, disksWith(util), StorageEventsService.make()),
    });
    const fsOf = (a: AgentCfg): Promise<string> => Effect.runPromise(collect.fsOf(cfg, a));
    expect(await fsOf(omar)).toBe('btrfs (converted 2026-12-01)');
    expect(await fsOf({ ...omar, owner: 'sara@example.com' })).toBe('btrfs'); // made btrfs
    fs = 'ext4';
    expect(await fsOf(omar)).toBe('ext4');
  });

  test("status and doctor print each disk's conversion", async () => {
    const tmp = temp();
    const cfg = perPerson({}, tmp);
    const p = { state: 'copying', at: 0, why: '', data: 27 * GIB, started: 0, copied: 11 * GIB, eta: 360 };
    saveProgress(cfg, 'sara-example-com', { ...p, fresh: true, passes: 1 });
    saveProgress(cfg, 'omar-example-com', { ...p, state: 'paused', why: 'the copy ran too long' });
    const active = { ...mounted, run: fakeRun(() => [0, 'active']) };
    const checks = new Checks();
    await Effect.runPromise(doctorWith({ util: active }).storage.storage(cfg, checks));
    const util = utilWith(active);
    const { command } = statusWith({
      util: { ...active, isRoot: Effect.succeed(true) },
      collect: { collect: () => Effect.succeed({ core: {}, agents: [], companions: [] }) },
      queues: { hostJobs: () => Effect.succeed([]) },
      convert: StorageConvertService.make(util, disksWith(util), StorageEventsService.make()),
      disks: disksWith(util),
      records: { last: () => Effect.succeed({}) },
      deps: DepsService.make(util, StacksPinsService.make(util)),
      companionState: { summary: () => Effect.succeed([]) },
    });
    const shown = await Effect.runPromise(command.show({ ...cfg, name: 'lab', domain: 'x', hub_domain: 'y' }));
    const converts = Object.fromEntries(
      checks.items.filter((c) => c.id.startsWith('convert')).map((c) => [c.id, c.severity]),
    );
    expect(converts['convert-sara-example-com']).toBe('ok');
    expect(converts['convert-omar-example-com']).toBe('warning');
    expect(OUT.messages).toContain('sara-example-com disk: ext4 → btrfs · Copying 40% · 11 of 27 GB · ~6 min left');
    expect(shown.conversions?.['omar-example-com']).toContain('Paused: the copy ran too long');
  });

  test('doctor shows what each agent stores, as the hub does', async () => {
    const tmp = temp();
    const cfg = perPerson({}, tmp);
    mkdirSync(`${tmp}/hub/watch`, { recursive: true });
    const items = [
      { agent: 'sara', path: '', bytes: 3 * GIB },
      { agent: 'sara', path: 'home', bytes: 2 * GIB },
    ];
    writeFileSync(`${tmp}/hub/watch/usage.json`, JSON.stringify({ scan: { at: 5, items, stored: true } }));
    const checks = new Checks();
    const { storage } = doctorWith({
      util: mounted,
      disks: { usage: () => Effect.succeed({ size: 60 * GIB, used: 9 * GIB, avail: 51 * GIB }) },
    });
    await Effect.runPromise(storage.storage(cfg, checks));
    const sara = checks.items.find((c) => c.id === 'storage-sara-example-com')?.message;
    expect(sara).toContain('9.0 of 60 GiB used, its agents store 3.0 GiB (last scan)');
  });
});
