// The folders kept in the agents' pool (the host agent's, the backups, the queues, the releases and Bun, the build
// cache, the Docker volumes): the plan apply makes, what agentlab-disks mounts at boot, the move with every command
// faked, the copy check with a real rsync, and doctor.
import { afterEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type * as config from '#agentctl/src/core/config.ts';
import { Failed, OUT, Plan, type UtilApi } from '#agentctl/src/core/util.ts';
import * as hostagent from '#agentctl/src/features/host-agent/utils/hostagent.ts';
import { Checks } from '#agentctl/src/features/stacks/utils/health.ts';
import {
  StorageDisksService,
  StorageEventsService,
  StoragePoolfoldersService,
  StoragePoolmoveService,
  type StorageDisks,
  type StoragePoolfolders,
  type StoragePoolmove,
} from '#agentctl/src/features/storage/index.ts';
import type { Deploy } from '#agentctl/src/features/storage/utils/deploy.ts';
import {
  beforePool,
  COPY,
  dropInPath,
  dropInText,
  foldersOf,
  moveJob,
  QUEUE_UNIT,
  ROOTS,
  type PoolFolder,
} from '#agentctl/src/features/storage/utils/poolfolders.ts';
import { hostEvents, ONE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';

const GIB = 2 ** 30;

afterEach(() => {
  quiet();
});

function pooled(d: string, sections: Record<string, unknown> = {}): config.Cluster {
  return resolve(ONE, {
    cluster__data: d,
    storage__pool_size: '100G',
    storage__budget: '100G',
    host_agent__enabled: true,
    host_agent__port: 7181,
    ...sections,
  });
}

// a host agent under `d` whose folder holds its files (a sign-in, an SSH key), the backups none yet
function holding(d: string): config.Cluster {
  const cfg = pooled(d);
  const home = cfg.host_agent.home;
  mkdirSync(`${home}/.claude`, { recursive: true });
  writeFileSync(`${home}/.claude/.credentials.json`, '{}');
  mkdirSync(`${home}/.ssh`);
  writeFileSync(`${home}/.ssh/id_ed25519`, 'key');
  return cfg;
}

const folders = (cfg: config.Cluster): PoolFolder[] => foldersOf(cfg, ROOTS);
const hostAgentOf = (cfg: config.Cluster): PoolFolder => folders(cfg)[0] as PoolFolder;

// why a call failed, or '' when it went through
const failure = (call: Effect.Effect<unknown, unknown>): Promise<string> =>
  Effect.runPromise(call).then(
    () => '',
    (e: unknown) => (e instanceof Failed ? e.message : 'not Failed'),
  );

// What the host answers: a mounted btrfs pool with room, the tools, nothing in the way. A test changes these between calls.
interface Host {
  bytes: number;
  fs: string;
  mounted: (path: string) => boolean;
  holders: string[];
  inside: string[];
  jobActive: boolean;
  // the command line a command fails from (starts with it), and what the check's rsync still finds
  fail: string;
  changed: string;
}

interface Pool {
  host: Host;
  ran: string[][];
  util: UtilApi;
  disks: StorageDisks;
  pools: StoragePoolfolders;
  move: StoragePoolmove;
}

// The services over a fake host under `d`: every command is answered here (and kept in `ran`) but mv and rmdir, which
// run for real in the throwaway folder, and the units are `d`'s own.
function poolAt(d: string, bytes = 0): Pool {
  quiet();
  const host: Host = {
    bytes,
    fs: 'btrfs',
    mounted: (p) => p === `${d}/agents`,
    holders: [],
    inside: [],
    jobActive: false,
    fail: '',
    changed: '',
  };
  const ran: string[][] = [];
  const answer = (cmd: string[]): [number, string] => {
    const line = cmd.join(' ');
    if (host.fail && line.startsWith(host.fail)) return [1, 'no'];
    if (cmd[0] === 'mv' || cmd[0] === 'rmdir') return [Bun.spawnSync(cmd).exitCode, ''];
    if (cmd[0] === 'btrfs') mkdirSync(cmd.at(-1) ?? '', { recursive: true });
    if (cmd[0] === 'findmnt') return [0, host.inside.join('\n')];
    if (cmd[0] === 'systemctl' && cmd[1] === 'is-active') {
      if (cmd.includes('-q')) return [0, '']; // a unit that is running
      return host.jobActive ? [0, 'active'] : [3, 'inactive'];
    }
    if (host.changed && cmd.includes('--itemize-changes')) return [0, host.changed];
    return [0, ''];
  };
  const util = utilWith({
    run: fakeRun(answer, ran),
    which: () => Effect.succeed('/usr/bin/tool'),
    isMount: (p) => Effect.succeed(host.mounted(p)),
    isRoot: Effect.succeed(true),
    needRoot: () => Effect.void,
  });
  const disks: StorageDisks = {
    ...StorageDisksService.make(util, {} as Deploy),
    mountFs: () => Effect.succeed(host.fs),
    holders: () => Effect.succeed(host.holders),
    usage: () => Effect.succeed({ size: 100 * GIB, used: 46 * GIB, avail: 53 * GIB }),
  };
  const pools = StoragePoolfoldersService.make(util, disks, {
    systemd: `${d}/systemd`,
    roots: { releases: `${d}/opt/releases`, bun: `${d}/opt/bun` },
    bytes: () => host.bytes,
  });
  const move = StoragePoolmoveService.make(util, disks, pools, StorageEventsService.make());
  return { host, ran, util, disks, pools, move };
}

// the commands that change something: what was only read is left out
const changes = (ran: string[][]): string[][] =>
  ran.filter((c) => c[0] !== 'findmnt' && !(c[0] === 'systemctl' && c[1] === 'is-active'));

describe('Which folders, and where', () => {
  test('everything agentlab writes that can live in the pool, each a subvolume there, and what stops for a move', () => {
    const cfg = pooled('/d');
    const ha = hostAgentOf(cfg);
    const run = ['agentlab-watch.service', 'agentlab-throttle.service'];
    expect(folders(cfg).map((f) => [f.name, f.path, f.sub, f.stop, f.containers, f.units])).toEqual([
      ['host-agent', '/d/hostagent', '/d/agents/.agentlab/host-agent', [hostagent.UNIT], false, [hostagent.UNIT]],
      ['backups', '/d/backups', '/d/agents/.agentlab/backups', [], false, []],
      ['queues', '/d/queues', '/d/agents/.agentlab/queues', [QUEUE_UNIT], true, [QUEUE_UNIT]],
      ['releases', '/opt/agentlab/releases', '/d/agents/.agentlab/releases', [], false, run],
      ['bun', '/opt/agentlab/bun', '/d/agents/.agentlab/bun', [], false, run],
      ['build-cache', '', '/d/agents/.agentlab/build-cache', [], false, []],
      ['volumes', '', '/d/agents/.agentlab/volumes', [], false, []],
    ]);
    expect(ha.keys).toContain('home/.claude/.credentials.json');
    expect(ha.keys).toContain(`home/${hostagent.T3_DB}`);
    expect(ha.keys).toContain('home/.ssh');
    expect(beforePool(ha)).toBe('/d/hostagent.before-pool');
    expect(folders(pooled('/d', { host_agent__enabled: false })).map((f) => f.name)).not.toContain('host-agent');
  });

  test('agentlab-disks mounts the pool, then binds each folder that has a place outside it', async () => {
    const [d, done] = tempDir();
    try {
      const { pools } = poolAt(d);
      const list = (cfg: config.Cluster): Promise<string> => Effect.runPromise(pools.mountsList(cfg));
      const cfg = pooled('/d', { storage__pool_image: '/d/pool.img' });
      expect((await list(cfg)).split('\n')).toEqual([
        'image\t/d/pool.img\t/d/agents',
        'bind\t/d/agents/.agentlab/host-agent\t/d/hostagent',
        'bind\t/d/agents/.agentlab/backups\t/d/backups',
        'bind\t/d/agents/.agentlab/queues\t/d/queues',
        // a test's roots are its own
        `bind\t/d/agents/.agentlab/releases\t${d}/opt/releases`,
        `bind\t/d/agents/.agentlab/bun\t${d}/opt/bun`,
        '',
      ]);
      expect(await list(pooled('/d', { storage__pool_size: '' }))).toBe('');
    } finally {
      done();
    }
  });

  test('only on a shared pool image, mounted and btrfs', async () => {
    const [d, done] = tempDir();
    try {
      const { pools, host } = poolAt(d);
      const why = (cfg: config.Cluster): Promise<string> => Effect.runPromise(pools.notInPool(cfg));
      expect(await why(pooled(d))).toBe('');
      expect(await why(pooled(d, { storage__pool_size: '' }))).toBe(
        "the agents' storage is not a shared pool image ([storage] pool_size)",
      );
      host.fs = 'ext4';
      expect(await why(pooled(d))).toBe('the pool is ext4, not btrfs');
      host.mounted = () => false;
      expect(await why(pooled(d))).toBe(`the pool is not mounted at ${d}/agents`);
    } finally {
      done();
    }
  });

  test('the move runs in a capped unit of its own in the pool slice, outside the host agent', () => {
    const cmd = moveJob('cluster.toml', 'host-agent');
    expect(cmd.slice(0, 4)).toEqual(['systemd-run', '--unit', 'agentlab-pool-host-agent', '--collect']);
    for (const p of ['Slice=agentlab.slice', 'MemoryMax=3G', 'MemorySwapMax=0']) expect(cmd).toContain(p);
    expect(cmd.slice(-5)).toEqual([
      '--config',
      join(process.cwd(), 'cluster.toml'),
      'storage',
      'into-pool',
      'host-agent',
    ]);
  });
});

describe('A move refused', () => {
  test('says why: no room in the pool, containers on it, mounts inside, a leftover', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = holding(d);
      const f = hostAgentOf(cfg);
      const { pools, host } = poolAt(d);
      const why = (x: PoolFolder, size: number): Promise<string> => Effect.runPromise(pools.refused(cfg, x, size));
      expect(await why(f, 13e9)).toBe('');
      expect(await why(f, 50 * GIB)).toBe(
        'the pool has 57 GB free and the copy needs 59 GB: free some of the pool, or raise [storage] budget',
      );
      host.holders = ['abc123'];
      expect(await why(f, GIB)).toBe('running containers use it (abc123): stop them first');
      // the queues' containers are the move's to stop
      expect(await why(folders(cfg).find((x) => x.name === 'queues') as PoolFolder, GIB)).toBe('');
      host.inside = [`${d}/hostagent/workspace/x`];
      expect(await why(f, GIB)).toStartWith(`${d}/hostagent/workspace/x mounted inside it`);
      mkdirSync(beforePool(f));
      expect(await why(f, GIB)).toBe(
        `${d}/hostagent.before-pool is left from an earlier move: look in it and remove it first`,
      );
    } finally {
      done();
    }
  });
});

describe('Apply', () => {
  const ensure = (pool: Pool, cfg: config.Cluster, plan: Plan, config = 'cluster.toml'): Promise<string[]> =>
    Effect.runPromise(Effect.map(pool.pools.ensure(cfg, plan, config), (moving) => [...moving]));

  test('a folder that holds files is handed to its job; an empty one is made in the pool at once', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = holding(d);
      const pool = poolAt(d, 13e9);
      mkdirSync(`${d}/queues/hub`, { recursive: true });
      expect(await ensure(pool, cfg, new Plan(true, pool.util))).toEqual(['host-agent', 'queues']);
      const at = `${d}/agents/.agentlab`;
      expect(OUT.changes.map((c) => c.change)).toEqual([
        `move ${d}/hostagent (13 GB) into the agents' pool once this agentctl is done: agentlab-pool-host-agent ` +
          `copies it, stops ${hostagent.UNIT} for the last changes, checks the copy and binds it in place; the ` +
          `folder stays as ${d}/hostagent.before-pool (journalctl -u agentlab-pool-host-agent)`,
        `make ${d}/backups a folder in the agents' pool (${at}/backups)`,
        `move ${d}/queues (13 GB) into the agents' pool once this agentctl is done: agentlab-pool-queues copies it, ` +
          `stops ${QUEUE_UNIT} and the containers that use it for the last changes, checks the copy and binds it ` +
          `in place; the folder stays as ${d}/queues.before-pool (journalctl -u agentlab-pool-queues)`,
        `make ${d}/opt/releases a folder in the agents' pool (${at}/releases)`,
        `make ${d}/opt/bun a folder in the agents' pool (${at}/bun)`,
        `make the build-cache folder in the agents' pool (${at}/build-cache)`,
        `make the volumes folder in the agents' pool (${at}/volumes)`,
      ]);
      expect(OUT.messages.join('\n')).toContain(moveJob('cluster.toml', 'host-agent').join(' '));
      // already under way: nothing new, still the job's to restart
      pool.host.jobActive = true;
      quiet();
      expect(await ensure(pool, cfg, new Plan(true, pool.util))).toEqual(['host-agent', 'queues']);
      expect(OUT.changes.map((c) => c.change).filter((c) => c.startsWith('move'))).toEqual([]);
    } finally {
      done();
    }
  });

  test('a folder that would not fit stays, with a warning, and apply restarts as ever', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = holding(d);
      const pool = poolAt(d, 60 * GIB);
      expect(await ensure(pool, cfg, new Plan(true, pool.util))).toEqual([]);
      expect(OUT.warnings.join('\n')).toContain(
        `${d}/hostagent stays outside the agents' pool: the pool has 57 GB free`,
      );
    } finally {
      done();
    }
  });

  test('moved: bound again if it is not, and its units told to wait for it at boot', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = pooled(d);
      const f = hostAgentOf(cfg);
      const pool = poolAt(d);
      const systemd = `${d}/systemd`;
      // `ROOTS` are the real ones: this host's folders are under `d`
      const here = foldersOf(cfg, { releases: `${d}/opt/releases`, bun: `${d}/opt/bun` });
      for (const x of here.filter((y) => y.name !== 'host-agent')) mkdirSync(x.sub, { recursive: true });
      mkdirSync(f.sub, { recursive: true });
      // the drop-in from before each folder had its own goes
      const legacy = `${systemd}/${hostagent.UNIT}.d/20-pool-folder.conf`;
      mkdirSync(`${systemd}/${hostagent.UNIT}.d`, { recursive: true });
      writeFileSync(legacy, dropInText(f));
      expect(await ensure(pool, cfg, new Plan(true, pool.util))).toEqual([]);
      const got = OUT.changes.map((c) => c.change);
      expect(got.slice(0, 3)).toEqual([
        `bind ${f.sub} at ${d}/hostagent`,
        `remove ${legacy}`,
        `write ${dropInPath(systemd, hostagent.UNIT, f)} (${hostagent.UNIT} waits for ${d}/hostagent at boot)`,
      ]);
      const mine = here.find((x) => x.name === 'releases') as PoolFolder;
      for (const unit of mine.units)
        expect(got).toContain(`write ${dropInPath(systemd, unit, mine)} (${unit} waits for ${mine.path} at boot)`);
      expect(dropInPath(systemd, 'agentlab-watch.service', mine)).toBe(
        `${d}/systemd/agentlab-watch.service.d/20-pool-releases.conf`,
      );
      expect(dropInText(f)).toBe(
        "# agentlab: a folder it uses lives in the agents' pool, bound at boot by agentlab-disks; written by agentctl apply.\n" +
          `[Unit]\nAfter=agentlab-disks.service\nRequiresMountsFor=${d}/hostagent\n\n` +
          `[Service]\nExecStartPre=/usr/bin/mountpoint -q ${d}/hostagent\n`,
      );
      // settled: bound, their drop-ins written
      pool.host.mounted = () => true;
      for (const x of here)
        for (const unit of x.units) {
          mkdirSync(`${systemd}/${unit}.d`, { recursive: true });
          writeFileSync(dropInPath(systemd, unit, x), dropInText(x));
        }
      rmSync(legacy);
      quiet();
      await ensure(pool, cfg, new Plan(true, pool.util));
      expect(OUT.changes).toEqual([]);
    } finally {
      done();
    }
  });

  test('nothing on a host without a pool image', async () => {
    const [d, done] = tempDir();
    try {
      holding(d);
      const pool = poolAt(d);
      expect(await ensure(pool, pooled(d, { storage__pool_size: '' }), new Plan(true, pool.util), 'x')).toEqual([]);
      expect(OUT.changes).toEqual([]);
    } finally {
      done();
    }
  });
});

describe('The move', () => {
  // `fail` starts the command that fails, `changed` is what the check's rsync still finds.
  function fakeHost(d: string, bytes: number, fail = '', changed = ''): Pool {
    const pool = poolAt(d, bytes);
    pool.host.fail = fail;
    pool.host.changed = changed;
    return pool;
  }

  test('copies live, stops the host agent, checks the copy, sets the folder aside, binds the copy, starts it', async () => {
    const [d, done] = tempDir();
    const stopHost = hostEvents(d);
    try {
      const cfg = holding(d);
      const { ran, move } = fakeHost(d, 13e9);
      await Effect.runPromise(move.job(cfg, 'host-agent'));
      const dir = `${d}/hostagent`;
      const sub = `${d}/agents/.agentlab/host-agent`;
      const copy = [...COPY, `${dir}/`, `${sub}.new/`];
      expect(changes(ran)).toEqual([
        ['btrfs', 'subvolume', 'create', `${sub}.new`],
        copy,
        ['systemctl', 'stop', hostagent.UNIT],
        copy,
        [...COPY, '--dry-run', '--itemize-changes', `${dir}/`, `${sub}.new/`],
        ['find', dir, '-xdev', '-printf', '%y %s\\n'],
        ['find', `${sub}.new`, '-xdev', '-printf', '%y %s\\n'],
        ['cmp', '-s', `${dir}/home/.claude/.credentials.json`, `${sub}.new/home/.claude/.credentials.json`],
        ['cmp', '-s', `${dir}/home/.ssh/id_ed25519`, `${sub}.new/home/.ssh/id_ed25519`],
        ['mv', '-T', dir, `${dir}.before-pool`],
        ['mv', '-T', `${sub}.new`, sub],
        ['mount', '--bind', sub, dir],
        ['systemctl', 'daemon-reload'],
        ['systemctl', 'start', hostagent.UNIT],
      ]);
      expect(readFileSync(`${dir}.before-pool/home/.ssh/id_ed25519`, 'utf8')).toBe('key'); // kept, not deleted
      expect(readFileSync(dropInPath(`${d}/systemd`, hostagent.UNIT, hostAgentOf(cfg)), 'utf8')).toContain(
        `RequiresMountsFor=${dir}`,
      );
      expect(readFileSync(`${d}/hub/watch/events.jsonl`, 'utf8')).toContain("moved into the agents' pool");
    } finally {
      await stopHost();
      done();
    }
  });

  test('a failed bind puts the folder back and starts the host agent all the same', async () => {
    const [d, done] = tempDir();
    const stopHost = hostEvents(d);
    try {
      const cfg = holding(d);
      const dir = `${d}/hostagent`;
      const sub = `${d}/agents/.agentlab/host-agent`;
      const { ran, move, util } = fakeHost(d, GIB, 'mount --bind');
      expect(await failure(move.job(cfg, 'host-agent'))).toStartWith('mount --bind');
      expect(changes(ran).slice(-4)).toEqual([
        ['rmdir', dir],
        ['mv', '-T', sub, `${sub}.new`],
        ['mv', '-T', `${dir}.before-pool`, dir],
        ['systemctl', 'start', hostagent.UNIT],
      ]);
      expect(readFileSync(`${dir}/home/.ssh/id_ed25519`, 'utf8')).toBe('key');
      expect(await Effect.runPromise(util.exists(`${dir}.before-pool`))).toBe(false);
      expect(await Effect.runPromise(util.isDir(`${sub}.new`))).toBe(true); // the copy stays for the next try
      expect(readFileSync(`${d}/hub/watch/events.jsonl`, 'utf8')).toContain('"ok":false');
    } finally {
      await stopHost();
      done();
    }
  });

  test('a copy that does not match is never swapped in', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = holding(d);
      const { ran, move } = fakeHost(d, GIB, '', '>f+++++++++ home/new-file');
      expect(await failure(move.job(cfg, 'host-agent'))).toBe(
        'the copy does not match the folder: rsync still finds changes: >f+++++++++ home/new-file',
      );
      expect(ran.some((c) => c[0] === 'mv')).toBe(false);
      expect(ran.at(-1)).toEqual(['systemctl', 'start', hostagent.UNIT]);
    } finally {
      done();
    }
  });

  test('backups move with nothing to stop or start', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = pooled(d);
      mkdirSync(`${d}/backups/2026-12-01`, { recursive: true });
      const { ran, move } = fakeHost(d, GIB);
      await Effect.runPromise(move.job(cfg, 'backups'));
      expect(ran.some((c) => c[0] === 'systemctl' && c[1] !== 'daemon-reload' && c[1] !== 'is-active')).toBe(false);
      expect(ran.at(-1)).toEqual(['mount', '--bind', `${d}/agents/.agentlab/backups`, `${d}/backups`]);
    } finally {
      done();
    }
  });

  test('the queues: their unit and the containers that mount them stop for the last changes and start again; the Valkey files come across', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = pooled(d);
      mkdirSync(`${d}/queues/hub/appendonlydir`, { recursive: true });
      writeFileSync(`${d}/queues/hub/appendonlydir/appendonly.aof.1.incr.aof`, 'SET a 1');
      writeFileSync(`${d}/queues/hub/dump.rdb`, 'REDIS0011');
      const { ran, move, host } = fakeHost(d, GIB);
      host.holders = ['hub0123', 'docket456'];
      await Effect.runPromise(move.job(cfg, 'queues'));
      const dir = `${d}/queues`;
      const sub = `${d}/agents/.agentlab/queues`;
      const copy = [...COPY, `${dir}/`, `${sub}.new/`];
      const order = changes(ran).filter((c) => c[0] !== 'find' && c[0] !== 'cmp' && !c.includes('--itemize-changes'));
      expect(order).toEqual([
        ['btrfs', 'subvolume', 'create', `${sub}.new`],
        copy,
        ['systemctl', 'stop', QUEUE_UNIT],
        ['docker', 'stop', 'hub0123', 'docket456'],
        copy,
        ['mv', '-T', dir, `${dir}.before-pool`],
        ['mv', '-T', `${sub}.new`, sub],
        ['mount', '--bind', sub, dir],
        ['systemctl', 'daemon-reload'],
        ['docker', 'start', 'hub0123', 'docket456'],
        ['systemctl', 'start', QUEUE_UNIT],
      ]);
      // the files as they were stay beside it, byte for byte
      expect(readFileSync(`${dir}.before-pool/hub/appendonlydir/appendonly.aof.1.incr.aof`, 'utf8')).toBe('SET a 1');
      expect(readFileSync(dropInPath(`${d}/systemd`, QUEUE_UNIT, folders(cfg)[2] as PoolFolder), 'utf8')).toContain(
        `ExecStartPre=/usr/bin/mountpoint -q ${dir}`,
      );
    } finally {
      done();
    }
  });

  test('the queues: a failed copy check still starts what it stopped', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = pooled(d);
      mkdirSync(`${d}/queues/hub`, { recursive: true });
      const { ran, move, host } = fakeHost(d, GIB, '', '>f+++++++++ hub/dump.rdb');
      host.holders = ['hub0123'];
      expect(await failure(move.job(cfg, 'queues'))).toStartWith('the copy does not match the folder');
      expect(ran.some((c) => c[0] === 'mv')).toBe(false);
      expect(ran.slice(-2)).toEqual([
        ['docker', 'start', 'hub0123'],
        ['systemctl', 'start', QUEUE_UNIT],
      ]);
    } finally {
      done();
    }
  });

  test('the releases move with nothing stopped: only agentctl writes them, and the move holds its lock', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = pooled(d);
      const { ran, move, util } = fakeHost(d, GIB);
      mkdirSync(`${d}/opt/releases/abc-partial`, { recursive: true });
      symlinkSync('abc-partial', `${d}/opt/releases/current`);
      await Effect.runPromise(move.job(cfg, 'releases'));
      expect(ran.some((c) => c[0] === 'systemctl' && c[1] !== 'daemon-reload' && c[1] !== 'is-active')).toBe(false);
      expect(ran.some((c) => c[0] === 'docker')).toBe(false);
      expect(ran).toContainEqual(['mount', '--bind', `${d}/agents/.agentlab/releases`, `${d}/opt/releases`]);
      expect(await Effect.runPromise(util.exists(`${d}/opt/releases.before-pool/current`))).toBe(true);
    } finally {
      done();
    }
  });

  test('the build cache and the volumes have nothing to move', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = pooled(d);
      const { move } = fakeHost(d, GIB);
      expect(await failure(move.job(cfg, 'build-cache'))).toStartWith('no folder build-cache to move into the pool');
    } finally {
      done();
    }
  });

  test('one that would not fit stops nothing', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = holding(d);
      const { ran, move } = fakeHost(d, 60 * GIB);
      expect(await failure(move.job(cfg, 'host-agent'))).toStartWith(
        `${d}/hostagent stays outside the agents' pool: the pool has 57 GB free`,
      );
      expect(changes(ran)).toEqual([]);
    } finally {
      done();
    }
  });

  test.skipIf(!Bun.which('rsync'))('the check finds a key file changed in place and a file too many', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = holding(d);
      const f = hostAgentOf(cfg);
      const to = `${d}/copy`;
      // the real commands: only the units and the pool are the host's own
      const move = StoragePoolmoveService.make(
        utilWith(),
        {} as StorageDisks,
        {} as StoragePoolfolders,
        StorageEventsService.make(),
      );
      const differs = (): Promise<string> => Effect.runPromise(move.copyDiffers(f, f.path, to));
      Bun.spawnSync(['cp', '-a', `${f.path}/.`, `${to}/`]);
      expect(await differs()).toBe('');
      const key = `${to}/home/.ssh/id_ed25519`;
      const was = statSync(key);
      writeFileSync(key, 'kez'); // same size, same time: only the bytes tell
      utimesSync(key, was.atime, was.mtime);
      expect(await differs()).toBe('home/.ssh/id_ed25519 differ');
      writeFileSync(`${to}/home/extra`, '');
      expect(await differs()).toStartWith('rsync still finds changes: *deleting');
    } finally {
      done();
    }
  });
});

describe('Doctor', () => {
  test('each folder in the pool and bound, its size against its share, and what a move left', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = pooled(d);
      const { pools, host } = poolAt(d, 13e9);
      const by = async (): Promise<Map<string, { ok: boolean; severity: string; message: string; fix: string }>> => {
        const c = new Checks();
        await Effect.runPromise(pools.checks(cfg, c));
        return new Map(c.items.map((x) => [x.id, x]));
      };
      expect((await by()).get('pool-host-agent')).toMatchObject({
        severity: 'warning',
        message: `${d}/hostagent (13 GB) is not in the agents' pool yet, so the pool's cap does not hold it`,
      });
      const [ha, backups] = folders(cfg) as [PoolFolder, PoolFolder];
      mkdirSync(ha.sub, { recursive: true });
      mkdirSync(backups.sub, { recursive: true });
      expect((await by()).get('pool-host-agent')?.severity).toBe('error'); // not bound: it does not start
      host.mounted = () => true;
      expect((await by()).get('pool-host-agent')).toMatchObject({
        ok: false,
        severity: 'warning',
        message: `${d}/hostagent: 13 GB in the agents' pool, past its 13 GB share of it`,
      });
      host.bytes = GIB;
      expect((await by()).get('pool-backups')).toMatchObject({ ok: true });
      expect((await by()).has('pool-host-agent-before')).toBe(false);
      mkdirSync(beforePool(ha));
      expect((await by()).get('pool-host-agent-before')).toMatchObject({
        severity: 'warning',
        message: `${d}/hostagent.before-pool (1.1 GB) is ${d}/hostagent from before the pool, kept for you`,
        fix: `once it works from the pool, and with the owner's OK: sudo rm -rf ${d}/hostagent.before-pool`,
      });
      host.fs = 'ext4';
      expect([...(await by()).keys()]).toEqual(['pool-folders']);
    } finally {
      done();
    }
  });
});
