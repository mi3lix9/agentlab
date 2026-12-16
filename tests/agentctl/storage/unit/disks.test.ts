// Ported from cli/tests/test_cli.py: DiskSizes (sizes, shrinking, starting the ext4 -> btrfs conversion, unmounting and the
// filesystem). The conversion's lines and job are in convert.test.ts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type { Cluster } from '#agentctl/src/core/config.ts';
import { Failed, OUT, Plan } from '#agentctl/src/core/util.ts';
import {
  StorageConvertService,
  StorageEnsureService,
  StorageShrinkService,
  type StorageDisks,
} from '#agentctl/src/features/storage/index.ts';
import { majmin, NOCOW, undoFile, unitsOf, type Unit } from '#agentctl/src/features/storage/utils/disks.ts';
import { problems, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith, type Answer } from '#tests/agentctl/support/layers.ts';
import {
  blank,
  deployWith,
  disksWith,
  dryPlan,
  GIB,
  MIB,
  perPerson,
  saveProgress,
} from '#tests/agentctl/support/storage.ts';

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

// the changes a dry plan recorded
const planned = (): string[] => OUT.changes.map((c) => c.change);

function sizes(cfg: Cluster, hostGib: number): Record<string, string> {
  return Object.fromEntries(unitsOf(cfg, hostGib * GIB).map((u) => [u.name, u.size]));
}

describe('DiskSizes: sizes', () => {
  test('auto splits the host after its reserve', () => {
    let cfg = perPerson({ person_size: 'auto', host_reserve: '100G' });
    expect(sizes(cfg, 500)).toEqual({ 'sara-example-com': '200g', 'omar-example-com': '200g' });
    cfg = perPerson({ person_size: 'auto' }); // 15 % by default
    expect(sizes(cfg, 1000)['sara-example-com']).toBe('425g');
  });

  test('auto leaves fixed sizes alone', () => {
    const cfg = perPerson({ person_size: 'auto', host_reserve: '100G', person_sizes: { 'omar@example.com': '100G' } });
    expect(sizes(cfg, 500)).toEqual({ 'sara-example-com': '300g', 'omar-example-com': '100g' });
  });

  test('auto with nothing left fails', () => {
    const cfg = perPerson({ person_size: 'auto', host_reserve: '600G' });
    expect(() => sizes(cfg, 500)).toThrow(Failed);
  });

  test('a bad reserve is a config problem', () => {
    expect(problems(undefined, { storage__host_reserve: '120%' })).toContain('host_reserve');
    expect(problems(undefined, { storage__host_reserve: 'lots' })).toContain('host_reserve');
  });

  test('new disks are btrfs, and the filesystem is checked', async () => {
    const calls: string[] = [];
    const util = utilWith({
      run: fakeRun((cmd) => {
        calls.push(cmd[0] ?? '');
        return [0, ''];
      }),
    });
    await Effect.runPromise(disksWith(util).create(`${temp()}/new.img`, MIB, 'sara', 'btrfs'));
    expect(calls).toEqual(['mkfs.btrfs']); // a new image: nothing to check before formatting
    expect(resolve().storage.filesystem).toBe('btrfs');
    expect(problems(undefined, { storage__filesystem: 'zfs' })).toContain('[storage] filesystem');
  });
});

describe('DiskSizes: planning a shrink', () => {
  interface Shrink {
    busy?: boolean;
    freeGib?: number;
    mounted?: boolean;
    fs?: string;
  }

  async function planShrink(
    usedGib: number,
    haveGib: number,
    wantGib: number,
    { busy = false, freeGib = 500, mounted = true, fs = 'ext4' }: Shrink = {},
  ): Promise<[string[], string[]]> {
    const cfg = perPerson();
    const u = unitsOf(cfg, 0)[0];
    if (!u) throw new Error('no disk');
    const util = utilWith({ isMount: () => Effect.succeed(mounted) });
    const disks = disksWith(util, deployWith(), '/nonexistent', {
      usage: () => Effect.succeed({ size: 0, used: usedGib * GIB, avail: freeGib * GIB }),
      fsType: () => Effect.succeed(fs),
    });
    const deploy = deployWith({ agentBusy: () => Effect.succeed(busy) });
    OUT.changes = [];
    OUT.warnings = [];
    await Effect.runPromise(
      StorageShrinkService.make(util, disks, deploy).shrink(cfg, u, haveGib * GIB, wantGib * GIB, dryPlan(util)),
    );
    return [planned(), [...OUT.warnings]];
  }

  test('it goes to the asked size when the data fits', async () => {
    const [done] = await planShrink(50, 110, 88);
    expect(done.length).toBe(1);
    expect(done[0]).toContain('110 -> 88 GiB (stops agentlab-agent-sara');
  });

  test('it stops short of the data', async () => {
    const [done, warned] = await planShrink(90, 110, 88);
    expect(done[0]).toContain('110 -> 99 GiB');
    expect(warned.length).toBeGreaterThan(0);
  });

  test('it waits when it is not safe yet', async () => {
    expect((await planShrink(100, 110, 88))[0]).toEqual([]); // the data needs the room
    expect((await planShrink(10, 110, 109.5))[0]).toEqual([]); // too small a step to stop anyone for
    expect((await planShrink(10, 110, 88, { busy: true }))[0]).toEqual([]); // mid-turn
    expect((await planShrink(30, 110, 88, { freeGib: 40 }))[0]).toEqual([]); // no host room for the moved blocks
    expect((await planShrink(10, 110, 88, { mounted: false }))[0]).toEqual([]); // data unmeasured
  });

  test('a btrfs disk shrinks live with nobody stopped', async () => {
    // mid-turn, little host room: fine
    const [done] = await planShrink(50, 110, 88, { fs: 'btrfs', busy: true, freeGib: 1 });
    expect(done).toEqual(['shrink the sara-example-com disk 110 -> 88 GiB (live)']);
    expect((await planShrink(90, 110, 88, { fs: 'btrfs' }))[0]).toEqual([
      'shrink the sara-example-com disk 110 -> 99 GiB (live)',
    ]);
  });
});

describe('DiskSizes: an offline shrink', () => {
  interface Run {
    rcs?: Record<string, number>; // command (or 'e2fsck -n') -> exit code
    fail?: string; // the command that fails
    holder?: boolean; // another running container (the hub) mounts the disk
    startFails?: boolean;
  }

  async function runShrink({ rcs = {}, fail, holder = false, startFails = false }: Run = {}): Promise<{
    calls: string[];
    size: number;
    mounted: boolean;
    left: boolean;
    warned: string[];
  }> {
    const tmp = temp();
    const img = `${tmp}/sara.img`;
    blank(img, 8 * MIB);
    mkdirSync(`${tmp}/mnt`);
    mkdirSync(`${tmp}/proc`); // no process mounts the disk elsewhere
    const u: Unit = { name: 'sara', image: img, mount: `${tmp}/mnt`, size: '4m', stacks: ['agentlab-agent-sara'] };
    let mounted = true;
    const calls: string[] = [];
    const states = ['running', 'running', 'exited'];
    const answer = (cmd: string[]): Answer => {
      const docker = cmd[0] === 'docker';
      const name =
        cmd[0] === 'e2fsck' && cmd[1] === '-f' && cmd[2] === '-n'
          ? 'e2fsck -n'
          : docker
            ? cmd.slice(0, 2).join(' ')
            : (cmd[0] ?? '');
      // what is only read is not a step of the shrink
      if (name === 'blkid') return [0, 'ext4\n'];
      if (name === 'dumpe2fs') return [0, 'Block count:  1024\nBlock size:   4096\n']; // 4 MiB
      if (name === 'losetup' && cmd[1] === '-j') return [0, ''];
      calls.push(name);
      if (name === 'docker ps') return [0, holder ? 'c0ffee\nbeef00' : ''];
      if (name === 'docker inspect') return [0, `c0ffee ${tmp}/data|${tmp}/mnt|\nbeef00 ${tmp}/mnt-other|`];
      if (name === 'resize2fs') writeFileSync(undoFile(img), '');
      if (name === 'losetup') return [0, '/dev/loop9'];
      if (name === fail) return [1, `${name} failed`];
      if ((name === 'umount' || name === 'mount') && !rcs[name]) mounted = name === 'mount';
      return [rcs[name] ?? 0, ''];
    };
    const util = utilWith({
      run: fakeRun(answer),
      isMount: () => Effect.sync(() => mounted),
      sleep: () => Effect.void,
    });
    const deploy = deployWith({
      stackContainers: () => Effect.sync(() => [{ state: states.shift() ?? 'exited' } as never]),
      stop: () => Effect.sync(() => void calls.push('stop')),
      start: () =>
        Effect.suspend(() => {
          if (startFails) return Effect.fail(new Failed('coolify said no'));
          calls.push('start');
          return Effect.void;
        }),
    });
    const disks = disksWith(util, deploy, `${tmp}/proc`);
    OUT.warnings = [];
    await Effect.runPromise(StorageShrinkService.make(util, disks, deploy).shrinkOffline(perPerson(), u, 4 * MIB));
    const left = existsSync(undoFile(img));
    const size = statSync(img).size;
    return { calls, size, mounted, left, warned: [...OUT.warnings] };
  }

  test('it runs offline checks and cuts the image last', async () => {
    const { calls, size, mounted, left, warned } = await runShrink();
    expect(calls).toEqual([
      'stop',
      'docker ps',
      'umount',
      'e2fsck',
      'losetup',
      'resize2fs',
      'losetup',
      'e2fsck -n',
      'mount',
      'start',
    ]);
    expect([size, mounted, left, warned]).toEqual([4 * MIB, true, false, []]);
  });

  test('other containers holding the disk stop for the shrink and come back', async () => {
    const { calls, size, warned } = await runShrink({ holder: true });
    expect(calls.slice(1, 5)).toEqual(['docker ps', 'docker inspect', 'docker stop', 'umount']);
    expect([calls.slice(-2), size, warned]).toEqual([['docker start', 'start'], 4 * MIB, []]); // the hub first
  });

  test('a failed remount still brings back the hub, but not the agent', async () => {
    const { calls, mounted, warned } = await runShrink({ holder: true, rcs: { mount: 32 }, fail: 'resize2fs' });
    expect(calls).toContain('docker start');
    expect(calls).not.toContain('start'); // never on the bare folder under the mount point
    expect(mounted).toBe(false);
    expect(warned.some((w) => w.includes('stay stopped'))).toBe(true);
  });

  test('a stack that fails to start does not keep the hub down', async () => {
    const { calls, warned } = await runShrink({ holder: true, startFails: true });
    expect(calls).toContain('docker start');
    expect(warned.some((w) => w.includes('could not be started again'))).toBe(true);
  });

  test('a holder that is this agentctl says so', async () => {
    const disks = disksWith(utilWith());
    expect(await Effect.runPromise(disks.processOf(process.pid))).toBe(`${process.pid} (this agentctl)`);
  });

  test('a busy disk says what holds it', async () => {
    const { size, mounted, warned } = await runShrink({ rcs: { umount: 32 } });
    expect(warned[0]).toContain('mounts inside it:');
    expect(warned[0]).toContain('processes using it:');
    expect([size, mounted]).toEqual([8 * MIB, true]);
  });

  test('a refused shrink keeps the image and brings everything back', async () => {
    const { calls, size, mounted, left, warned } = await runShrink({ fail: 'resize2fs' });
    expect(calls.slice(-5)).toEqual(['resize2fs', 'losetup', 'e2fsck -n', 'mount', 'start']);
    expect([size, mounted, left]).toEqual([8 * MIB, true, false]);
    expect(warned[0]).toContain('not shrunk');
  });

  test('a damaged shrink is undone', async () => {
    const { calls, size, mounted, left } = await runShrink({ rcs: { 'e2fsck -n': 4 } });
    expect(calls).toContain('e2undo');
    expect([size, mounted, left, calls.at(-1)]).toEqual([8 * MIB, true, false, 'start']);
  });

  test('a failed undo leaves the disk alone', async () => {
    const { calls, size, mounted, left, warned } = await runShrink({ rcs: { 'e2fsck -n': 4 }, fail: 'e2undo' });
    expect([size, mounted, left]).toEqual([8 * MIB, false, true]);
    expect(calls).not.toContain('start');
    expect(warned.at(-1)).toContain('e2undo');
  });

  // ensureUnit over a host whose disk is `fs`, mounted or not
  function ensuring(fs: string, mounted: boolean, loop: string | null = null) {
    const util = utilWith({
      run: fakeRun((cmd) => {
        if (cmd[0] === 'blkid') return fs ? [0, `${fs}\n`] : [2, ''];
        if (cmd[0] === 'losetup') return [0, loop ?? ''];
        return [0, ''];
      }),
      isMount: () => Effect.succeed(mounted),
    });
    const deploy = deployWith();
    const disks = disksWith(util, deploy);
    return { util, ensure: StorageEnsureService.make(util, disks, StorageShrinkService.make(util, disks, deploy)) };
  }

  test('an interrupted shrink is checked before mounting', async () => {
    const tmp = temp();
    const img = `${tmp}/sara.img`;
    for (const path of [img, undoFile(img)]) writeFileSync(path, '');
    const u: Unit = { name: 'sara', image: img, mount: `${tmp}/mnt`, size: '1g', stacks: [] };
    const { util, ensure } = ensuring('', false);
    await Effect.runPromise(ensure.ensureUnit(perPerson(), u, dryPlan(util)));
    expect(planned()).toEqual([
      'roll back the interrupted shrink of the sara disk',
      `mount the sara disk at ${tmp}/mnt`,
    ]);
  });

  test('the shared pool never shrinks to a smaller budget', async () => {
    const tmp = temp();
    const img = `${tmp}/pool.img`;
    blank(img, 8 * MIB);
    const u: Unit = { name: 'pool', image: img, mount: `${tmp}/mnt`, size: '4m', stacks: [] };
    const { util, ensure } = ensuring('btrfs', true);
    await Effect.runPromise(ensure.ensureUnit(perPerson(), u, dryPlan(util)));
    expect(planned()).toEqual([]);
    expect(statSync(img).size).toBe(8 * MIB);
  });

  function live(resizeRc = 0): Promise<[string[], number]> {
    const tmp = temp();
    const img = `${tmp}/sara.img`;
    blank(img, 8 * MIB);
    const calls: string[] = [];
    const util = utilWith({
      run: fakeRun((cmd) => {
        if (cmd[0] === 'losetup' && cmd[1] === '-j') return [0, '/dev/loop9: x'];
        calls.push(cmd.slice(0, 3).join(' '));
        return [cmd[0] === 'btrfs' ? resizeRc : 0, resizeRc ? 'no space left' : ''];
      }),
      isMount: () => Effect.succeed(true),
    });
    const deploy = deployWith();
    const u: Unit = { name: 'sara', image: img, mount: `${tmp}/mnt`, size: '4m', stacks: ['agentlab-agent-sara'] };
    return Effect.runPromise(
      StorageShrinkService.make(util, disksWith(util, deploy), deploy).shrinkLive(u, 4 * MIB),
    ).then(() => [calls, statSync(img).size]);
  }

  test('a live shrink cuts the image only after btrfs moved the data', async () => {
    expect(await live()).toEqual([['btrfs filesystem resize', 'losetup -c /dev/loop9'], 4 * MIB]);
    expect(live(1)).rejects.toThrow(/not shrunk .*no space left/);
  });
});

describe('DiskSizes: starting a conversion', () => {
  // apply's view of an sara disk (an image holding `fs`) when the config wants `filesystem`: the plan it makes
  async function ensure(fs: string, filesystem = 'btrfs', converting = false): Promise<string[]> {
    const tmp = temp();
    const img = `${tmp}/sara.img`;
    blank(img, GIB);
    const u: Unit = { name: 'sara', image: img, mount: `${tmp}/mnt`, size: '1g', stacks: ['agentlab-agent-sara'] };
    const cfg = perPerson({ filesystem }, tmp);
    const util = utilWith({
      run: fakeRun((cmd) => {
        if (cmd[0] === 'blkid') return [0, `${fs}\n`];
        if (cmd[0] === 'systemctl' && cmd[1] === 'is-active') return [0, converting ? 'active' : 'inactive'];
        return [0, ''];
      }),
      isMount: () => Effect.succeed(false),
    });
    const deploy = deployWith();
    const disks = disksWith(util, deploy);
    const ensureService = StorageEnsureService.make(util, disks, StorageShrinkService.make(util, disks, deploy));
    const convert = StorageConvertService.make(util, disks, { event: () => Effect.void });
    const plan = dryPlan(util);
    OUT.changes = [];
    await Effect.runPromise(
      Effect.gen(function* applying() {
        if (yield* ensureService.ensureUnit(cfg, u, plan)) yield* convert.start(cfg, u, plan); // as apply does
      }),
    );
    return planned();
  }

  test('an ext4 disk starts its background conversion once, and only when asked', async () => {
    const [mount, background] = await ensure('ext4');
    expect(mount).toStartWith('mount the sara disk at '); // the agents run on ext4 meanwhile
    expect(background).toBe('convert the sara disk to btrfs in the background (no stop until its agents are idle)');
    expect((await ensure('ext4', 'btrfs', true)).length).toBe(1); // its job runs already: only the mount
    const btrfs = await ensure('btrfs'); // already btrfs: only mounted
    expect(btrfs.length).toBe(1);
    expect(btrfs[0]).toStartWith('mount the sara disk at ');
    expect((await ensure('ext4', 'ext4')).join(' ')).not.toContain('convert'); // ext4 asked for: left as it is
  });

  test('the job starts at idle priority, and a job a reboot killed resumes', async () => {
    const tmp = temp();
    const cfg = perPerson({}, tmp);
    const calls: string[][] = [];
    saveProgress(cfg, 'sara', { state: 'waiting', at: 0, why: '', data: 0, started: 0 });
    const util = utilWith({ run: fakeRun(() => [3, 'inactive'], calls), sleep: () => Effect.void });
    const convert = StorageConvertService.make(util, {} as StorageDisks, { event: () => Effect.void });
    const u: Unit = { name: 'sara', image: '', mount: '', size: '', stacks: [] };
    await Effect.runPromise(convert.start(cfg, u, new Plan(false, util), '/etc/agentlab/cluster.toml'));
    expect((await Effect.runPromise(convert.progress(cfg, 'sara')))?.state).toBe('paused'); // the job takes it from there
    const launch = calls.find((c) => c[0] === 'systemd-run') ?? [];
    expect(launch.slice(0, 3)).toEqual(['systemd-run', '--unit', 'agentlab-convert-sara']);
    expect(launch).toContain('IOSchedulingClass=idle');
    expect(launch).toContain('MemoryHigh=2G'); // its cache capped: no writeback bursts that stall the agents
    expect(launch).toContain('MemoryMax=3G');
    expect(launch).toContain('Slice=agentlab.slice');
    expect(launch.slice(-5)).toEqual(['--config', '/etc/agentlab/cluster.toml', 'storage', 'convert', 'sara']);
  });
});

describe('DiskSizes: unmounting and the filesystem', () => {
  // a proc folder: pid -> [its mount namespace, its mountinfo lines]
  function proc(mounts: Record<string, [string, string[]]>): string {
    const dir = temp();
    for (const [pid, [ns, lines]] of Object.entries(mounts)) {
      mkdirSync(`${dir}/${pid}/ns`, { recursive: true });
      symlinkSync(ns, `${dir}/${pid}/ns/mnt`);
      writeFileSync(`${dir}/${pid}/mountinfo`, `${lines.join('\n')}\n`);
    }
    return dir;
  }

  test('copies of the mount in other namespaces are found, one process each', async () => {
    const dir = proc({
      '1': ['mnt:[1]', ['36 1 8:1 / / rw', '40 36 7:0 / /opt/agents rw']], // the host's
      '2': ['mnt:[1]', ['40 36 7:0 / /opt/agents rw']], // the same namespace again
      '30': ['mnt:[9]', ['1 0 7:0 / /opt/agents rw', '2 1 7:0 /people/x /opt/agents/people/x rw']], // resolved's
      '41': ['mnt:[5]', ['1 0 8:1 / / rw']], // another disk only
    });
    expect(await Effect.runPromise(disksWith(utilWith()).mountedElsewhere('7:0', dir))).toEqual([
      ['1', '/opt/agents'],
      ['30', '/opt/agents/people/x'],
      ['30', '/opt/agents'],
    ]);
  });

  // unmount the disk mounted at `mnt`, which another namespace (pid 30) keeps mounted too
  async function unmount(attached: boolean): Promise<string[]> {
    const tmp = temp();
    const mnt = `${tmp}/mnt`;
    mkdirSync(mnt);
    const dir = proc({ '30': ['mnt:[9]', [`1 0 ${majmin(statSync(mnt).dev)} / ${mnt} rw`]] });
    const calls: string[] = [];
    const util = utilWith({
      run: fakeRun((cmd) => {
        if (cmd[0] === 'losetup') return [0, attached ? '/dev/loop0: x' : ''];
        calls.push(cmd.join(' '));
        return [0, ''];
      }),
      sleep: () => Effect.void,
    });
    await Effect.runPromise(disksWith(util, deployWith(), dir).unmount(mnt, '/opt/pool.img'));
    return calls.map((c) => c.replace(mnt, '<mnt>'));
  }

  test('the disk is unmounted in every namespace before anything works on it', async () => {
    expect(await unmount(false)).toEqual(['umount <mnt>', 'nsenter -t 30 -m umount <mnt>']);
    // a copy that would not go: nothing works on the disk
    expect(unmount(true)).rejects.toThrow(/still in use after unmounting it: .*\/mnt \(pid 30\)/);
  });

  // an agent's folder over a fake host whose filesystem is `fs()`
  function nocowWorld(fs: () => string) {
    const calls: { cmd: string; cwd: string }[] = [];
    const util = utilWith({
      run: fakeRun((cmd, opts) => {
        calls.push({ cmd: cmd.join(' '), cwd: opts.cwd ?? '' });
        if (cmd[0] === 'stat') return [0, fs() === 'btrfs' ? 'btrfs' : 'ext2/ext3'];
        return [0, cmd[0] === 'lsattr' ? '---------------------- x' : ''];
      }),
    });
    return { calls, disks: disksWith(util) };
  }

  test('busy database folders lose copy-on-write, on btrfs only', () => {
    const tmp = temp();
    let fs = 'btrfs';
    const { calls, disks } = nocowWorld(() => fs);
    const agent = `${tmp}/agent`;
    mkdirSync(agent);
    expect(Effect.runSync(disks.wantsNocow(agent, 'home/.t3/userdata'))).toBe(true); // missing: made with the flag
    Effect.runSync(disks.nocow(agent, 'home/.t3/userdata'));
    expect(statSync(`${agent}/home/.t3/userdata`).isDirectory()).toBe(true);
    expect(calls.map((c) => c.cmd)).toContain('chattr +C .'); // run inside the folder opened without following links
    expect(Effect.runSync(disks.wantsNocow(agent, 'home/.t3/userdata'))).toBe(true); // lsattr (faked) shows no C yet
    fs = 'ext4';
    expect(Effect.runSync(disks.wantsNocow(agent, 'home/.t3/userdata'))).toBe(false); // ext4 has no copy-on-write to turn off
  });

  test.each(NOCOW)('a link the agent put in %s is never followed: the place it points at is untouched', (sub) => {
    const tmp = temp();
    const { calls, disks } = nocowWorld(() => 'btrfs');
    const agent = `${tmp}/agent`;
    const outside = `${tmp}/outside`;
    mkdirSync(`${agent}/home`, { recursive: true });
    mkdirSync(outside);
    const first = sub.split('/').slice(0, 2).join('/'); // ~/.t3 or ~/.local
    symlinkSync(outside, `${agent}/${first}`);
    expect(() => Effect.runSync(disks.wantsNocow(agent, sub))).toThrow(`${agent}/${first} is a symlink`);
    expect(() => {
      Effect.runSync(disks.nocow(agent, sub));
    }).toThrow(/remove or rename .* then run agentctl apply again/);
    expect(readdirSync(outside)).toEqual([]);
    expect(statSync(outside).uid).toBe(process.getuid?.() ?? 0); // never handed to the agent
    expect(calls.filter((c) => c.cmd.startsWith('chattr'))).toEqual([]);
  });

  test('a converted image mounted from fstab boots as btrfs', () => {
    const tmp = temp();
    writeFileSync(
      `${tmp}/fstab`,
      '# /opt/homelab/agents-pool.img x ext4\nUUID=1 / ext4 defaults 0 1\n' +
        '/opt/homelab/agents-pool.img  /opt/homelab/agents  ext4  loop,noatime,nofail  0  2\n',
    );
    Effect.runSync(disksWith(utilWith()).fstabBtrfs('/opt/homelab/agents-pool.img', `${tmp}/fstab`));
    const lines = readFileSync(`${tmp}/fstab`, 'utf8').split('\n');
    expect(lines.slice(0, 2)).toEqual(['# /opt/homelab/agents-pool.img x ext4', 'UUID=1 / ext4 defaults 0 1']); // untouched
    expect(lines[2]).toBe(
      '/opt/homelab/agents-pool.img  /opt/homelab/agents  btrfs  loop,noatime,nofail,compress=zstd:1  0  0',
    );
  });
});
