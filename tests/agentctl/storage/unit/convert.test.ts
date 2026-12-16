// Ported from cli/tests/test_cli.py: DiskSizes (the ext4 -> btrfs conversion: its launch, its lines and the background
// job against real image files; what status and doctor say of it is consumers.test.ts).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Cluster } from '#agentctl/src/core/config.ts';
import type { LockApi } from '#agentctl/src/core/lock.ts';
import { Lock } from '#agentctl/src/core/lock.ts';
import { OUT, Util } from '#agentctl/src/core/util.ts';
import { IllegalStateError } from '#agentctl/src/core/utils/machine.ts';
import {
  StorageConvertService,
  StorageEventsService,
  StorageJobService,
  StorageShrinkService,
  StorageStagedService,
  type StorageCopier,
  type StorageDisks,
} from '#agentctl/src/features/storage/index.ts';
import {
  line,
  moveEvent,
  stageOf,
  WATCH_S,
  type Launch,
  type Progress,
  type State,
} from '#agentctl/src/features/storage/utils/convert.ts';
import type { Unit } from '#agentctl/src/features/storage/utils/disks.ts';
import { hostEvents, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith, type Answer } from '#tests/agentctl/support/layers.ts';
import { deployWith, disksWith, GIB, perPerson, saveProgress } from '#tests/agentctl/support/storage.ts';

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

const noEvents = { event: () => Effect.void };

describe('DiskSizes: launching the conversion', () => {
  interface Launched {
    got: Launch;
    p: Progress | null;
    seen: { atLaunch?: string | undefined; ran?: boolean; feed?: [string, string, boolean][] };
    said: string;
  }

  // apply's launch against a real state file: `job(cfg)` is what the job does by the first look (none: nothing yet),
  // `active` each answer of systemctl is-active (then the last again).
  async function launch(
    job?: (cfg: Cluster, convert: StorageConvertService['Service']) => Effect.Effect<void, unknown>,
    active: string[] = ['active'],
    systemdRun: [number, string] = [0, ''],
    journal = '',
  ): Promise<Launched> {
    const tmp = temp();
    const cfg = perPerson({}, tmp);
    const seen: Launched['seen'] = {};
    const answers = [...active];
    const stateFile = `${tmp}/state/convert-sara.json`;
    const stopHost = hostEvents(tmp);
    const fake = utilWith({
      run: fakeRun((cmd): Answer => {
        if (cmd[0] === 'systemd-run') {
          // the hub shows it from before the job
          seen.atLaunch = existsSync(stateFile)
            ? (JSON.parse(readFileSync(stateFile, 'utf8')) as { state: string }).state
            : undefined;
          return systemdRun;
        }
        if (cmd[0] === 'systemctl' && cmd[1] === 'is-active')
          return [0, answers.length > 1 ? (answers.shift() ?? '') : (answers[0] ?? '')];
        return cmd[0] === 'journalctl' ? [0, journal] : [0, ''];
      }),
      sleep: () =>
        Effect.suspend(() => {
          if (!job || seen.ran) return Effect.void;
          seen.ran = true;
          return Effect.orDie(job(cfg, convert));
        }),
    });
    const convert = StorageConvertService.make(fake, {} as StorageDisks, StorageEventsService.make());
    let got: Launch;
    try {
      got = await Effect.runPromise(convert.launch(cfg, 'sara', '/etc/agentlab/cluster.toml'));
    } finally {
      await stopHost();
    }
    try {
      seen.feed = readFileSync(`${tmp}/hub/watch/events.jsonl`, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { title: string; detail: string; ok: boolean })
        .map((e) => [e.title, e.detail, e.ok]);
    } catch {
      // no events
    }
    const said = OUT.messages.join('\n');
    quiet();
    return { got, p: await Effect.runPromise(convert.progress(cfg, 'sara')), seen, said };
  }

  test('apply says whether each conversion came up', async () => {
    const copying = (cfg: Cluster, convert: StorageConvertService['Service']): Effect.Effect<void, unknown> =>
      Effect.gen(function* moving() {
        const p = yield* convert.progress(cfg, 'sara');
        if (p) yield* convert.move(cfg, 'sara', p, 'copying');
      });
    const first = await launch(copying);
    expect([first.got.started, first.p?.state, first.seen.atLaunch]).toEqual([true, 'copying', 'starting']);
    expect(first.said).toContain(
      "sara disk: conversion started: watch it on the hub's Storage page or `agentctl status`",
    );
    const later = await launch(); // still getting ready after the wait, and its unit runs: started
    expect([later.got.started, later.p?.state]).toEqual([true, 'starting']);
  });

  test('a job that never comes up is an error, with its reason in red on the hub', async () => {
    const why = 'Traceback (most recent call last):\nModuleNotFoundError: No module named agentlab';
    const { got, p, seen } = await launch(undefined, ['active', 'failed'], [0, ''], why);
    expect(got.started).toBe(false);
    expect(got.why).toContain('ModuleNotFoundError: No module named agentlab');
    expect([p?.state, p?.why]).toEqual(['paused', `the job did not start: ${got.why}`]);
    expect(seen.feed?.length).toBe(1);
    const [title, detail, ok] = seen.feed?.[0] ?? [];
    expect([title, ok]).toEqual(['sara disk: btrfs conversion paused', false]);
    expect(detail).toContain('ModuleNotFoundError');
    const refused = await launch(undefined, ['active'], [1, 'Failed to start transient service unit: Unit exists']);
    expect(refused.got.why).toContain('Failed to start transient service unit'); // systemd-run's own refusal
    expect(refused.p?.state).toBe('paused');
  });

  test('a job that pauses itself at once says why', async () => {
    const noRoom = (cfg: Cluster, convert: StorageConvertService['Service']): Effect.Effect<void, unknown> =>
      Effect.gen(function* moving() {
        const p = yield* convert.progress(cfg, 'sara');
        if (p)
          yield* convert.move(
            cfg,
            'sara',
            p,
            'paused',
            'the host needs room for a copy of 10 GiB and still its reserve',
          );
      });
    const { got, p } = await launch(noRoom, ['inactive']);
    expect([got.started, got.why]).toEqual([false, p?.why ?? '']);
    expect(got.why).toContain('needs room for a copy');
  });

  test.skipIf(process.getuid?.() !== 0)("the unit's command comes up as systemd runs it", async () => {
    // the exact command apply hands systemd-run, run the way a unit runs it: no terminal, from /, a bare PATH
    const tmp = temp();
    const path = `${tmp}/cluster.toml`;
    writeFileSync(
      path,
      `[cluster]\nname = "test"\ndomain = "agents.example.com"\nhub_domain = "agents-hub.example.com"\n` +
        `data = "${tmp}"\ndeploy = "compose"\n\n[auth]\nmode = "cloudflare-access"\nadmins = ["boss@example.com"]\n\n` +
        `[auth.cloudflare]\nteam = "example"\n\n[[agents]]\nid = "sara"\nowner = "sara@example.com"\n\n` +
        `[storage]\nmode = "per-person"\nperson_size = "1g"\n`,
    );
    const cfg = perPerson({ person_size: '1g' }, tmp);
    const start = { state: 'starting', at: 0, why: '', data: 0, started: 0 };
    saveProgress(cfg, 'sara-example-com', start);
    const launched: string[][] = [];
    const fake = utilWith({ run: fakeRun(() => [0, 'inactive'], launched), sleep: () => Effect.void });
    const convert = StorageConvertService.make(fake, {} as StorageDisks, noEvents);
    await Effect.runPromise(convert.launch(cfg, 'sara-example-com', path));
    const unit = launched.find((c) => c[0] === 'systemd-run') ?? [];
    const command = unit.slice(unit.indexOf(process.execPath)); // what follows the unit's properties
    expect(command[0]).toBe(process.execPath);
    const env = unit.find((c) => c.startsWith('--setenv=AGENTLAB_CHECKOUT='))?.split('=')[2] ?? '';
    saveProgress(cfg, 'sara-example-com', start);
    const done = Bun.spawnSync(command, {
      cwd: '/',
      env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', AGENTLAB_CHECKOUT: env },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 60_000,
    });
    expect(done.stderr.toString()).not.toContain('error:');
    expect(done.exitCode).toBe(0);
    // no images or mounts here: it waits for btrfs-progs, or pauses for want of the disk, but never sits silent
    const after = await Effect.runPromise(convert.progress(cfg, 'sara-example-com'));
    expect(['blocked', 'paused']).toContain(after?.state ?? '');
  });
});

describe('DiskSizes: lines of a conversion', () => {
  test('a copy keeps how far it got for the hub and status', async () => {
    const got = await job({
      progress: [
        '  1,073,741,824  10%   50.00MB/s    0:03:00',
        '  3,221,225,472  30%   51.00MB/s    0:02:00 (xfr#4, ir-chk=1000/5000)',
        '  5,368,709,120  50%   51.20MB/s    0:01:40 (xfr#9, to-chk=1/20)',
      ],
    });
    const live = got.saves.filter((s) => s.state === 'copying' && s.copied);
    expect(live.length).toBe(1); // every PROGRESS_S (10 s), never at every watch
    const [first] = live;
    expect({
      copied: first?.copied,
      rate: first?.rate,
      eta: first?.eta,
      passes: first?.passes,
      fresh: first?.fresh,
    }).toEqual({ copied: 5 * GIB, rate: GIB / 2, eta: 10, passes: 1, fresh: true });
    expect(first && line(first, true)).toBe('ext4 → btrfs · Copying 50% · 5 of 10 GB · ~1 min left');
    expect(got.state).toBe('done');
  });

  test('a catch-up pass counts, and the wait names who it waits for', async () => {
    const got = await job({ busy: Array.from({ length: 61 }, () => true) }); // busy past CATCH_UP_S: a catch-up pass
    const wait = got.saves.find((s) => s.state === 'waiting' && s.busy);
    expect(wait?.busy).toEqual(['sara']);
    expect(wait && line(wait, true)).toBe('ext4 → btrfs · Copied · switches when its agents are idle (sara mid-turn)');
    const catchUp = got.saves.filter((s) => s.state === 'copying' && s.passes === 2);
    expect(catchUp.length).toBeGreaterThan(0);
    expect(catchUp[0]?.fresh).toBe(false); // only what changed: no percentage to tell
    expect(catchUp[0] && line(catchUp[0], true)).toBe('ext4 → btrfs · Catching up (pass 2) · 0.0 GB so far');
  });

  test('each state has its line, and a done one none', () => {
    const p = { at: 0, why: '', data: 0, started: 0 };
    const cases: [State, string][] = [
      ['starting', ''],
      ['switching', ''],
      ['paused', 'the copy ran too long'],
      ['blocked', 'btrfs-progs'],
      ['done', ''],
    ];
    const lines = Object.fromEntries(cases.map(([state, why]) => [state, line({ ...p, state, why }, true)]));
    expect(lines).toEqual({
      starting: 'ext4 → btrfs · Starting',
      switching: 'ext4 → btrfs · Switching (back in seconds)',
      paused: 'ext4 → btrfs · Paused: the copy ran too long · sudo agentctl apply retries',
      blocked: 'ext4 → btrfs · Waiting for btrfs-progs · sudo agentctl update installs it',
      done: '',
    });
    expect(line({ ...p, state: 'copying' }, false)).toBe(
      'ext4 → btrfs · Stopped (interrupted): the next agentctl apply resumes it',
    );
  });

  test("a disk's filesystem is the one mounted at its path, the last mount of it winning", async () => {
    const tmp = temp();
    writeFileSync(
      `${tmp}/mounts`,
      '/dev/loop1 /p/omar ext4 rw 0 0\n/dev/loop2 /p/omar btrfs rw,compress=zstd:1 0 0\n/dev/loop3 /p/sara ext4 rw 0 0\n',
    );
    const disks = disksWith(utilWith());
    const fs = (path: string): Promise<string> => Effect.runPromise(disks.mountFs(path, `${tmp}/mounts`));
    expect([await fs('/p/omar'), await fs('/p/sara'), await fs('/p/x')]).toEqual(['btrfs', 'ext4', '']);
  });

  test("each disk's conversion has its line, from its state file and its unit", async () => {
    const tmp = temp();
    const cfg = perPerson({}, tmp);
    const p = { state: 'copying', at: 0, why: '', data: 27 * GIB, started: 0, copied: 11 * GIB, eta: 360 };
    saveProgress(cfg, 'sara-example-com', { ...p, fresh: true, passes: 1 });
    saveProgress(cfg, 'omar-example-com', { ...p, state: 'paused', why: 'the copy ran too long' });
    const fake = utilWith({ run: fakeRun(() => [0, 'active']) });
    const convert = StorageConvertService.make(fake, disksWith(fake), noEvents);
    expect(await Effect.runPromise(convert.lines(cfg))).toEqual(
      new Map<string, [boolean, string]>([
        ['sara-example-com', [true, 'ext4 → btrfs · Copying 40% · 11 of 27 GB · ~6 min left']],
        ['omar-example-com', [false, 'ext4 → btrfs · Paused: the copy ran too long · sudo agentctl apply retries']],
      ]),
    );
  });

  test('what each agent stores is read from the watcher’s scan, as the hub does', async () => {
    const tmp = temp();
    const cfg = perPerson({}, tmp);
    const disks = disksWith(utilWith());
    mkdirSync(`${tmp}/hub/watch`, { recursive: true });
    const items = [
      { agent: 'sara', path: '', bytes: 3 * GIB },
      { agent: 'sara', path: 'home', bytes: 2 * GIB },
    ];
    writeFileSync(`${tmp}/hub/watch/usage.json`, JSON.stringify({ scan: { at: 5, items } }));
    expect(await Effect.runPromise(disks.stored(cfg))).toEqual([new Map<string, number>(), 0]); // an older scan measured file sizes
    writeFileSync(`${tmp}/hub/watch/usage.json`, JSON.stringify({ scan: { at: 5, items, stored: true } }));
    expect(await Effect.runPromise(disks.stored(cfg))).toEqual([new Map([['sara', 3 * GIB]]), 5]);
  });

  test('the conversion moves only along its machine', async () => {
    const cfg = perPerson({}, temp());
    const convert = StorageConvertService.make(utilWith(), {} as StorageDisks, noEvents);
    const p: Progress = { state: 'done', at: 0, why: '', data: 0, started: 0 };
    const refused = await Effect.runPromise(convert.move(cfg, 'sara', p, 'copying')).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(IllegalStateError);
  });

  test('each move is told on the hub with what it means', () => {
    expect(moveEvent('sara', 'paused', 'no room').ok).toBe(false);
    expect(moveEvent('sara', 'blocked', 'btrfs-progs').ok).toBe(true); // waiting for a fix, not a failure
  });
});

// The background job against real image files (their content names their filesystem) and a real state file; mounts,
// rsync, Docker and the agents' turns are not.
interface Job {
  rsyncRcs?: number[];
  avail?: number;
  hostFrees?: number[]; // the host's free bytes at each check while the first copy runs
  busy?: boolean[]; // each is-an-agent-busy answer (then idle)
  locked?: number; // how many switches find another agentctl change running
  state?: State; // a job that comes back to its progress
  staged?: boolean | string; // and its copy so far (true: a btrfs copy, or that image's content)
  lacks?: string[]; // commands not installed
  tmp?: string; // an earlier job's folder, to run it again
  progress?: string[]; // the first copy's rsync progress lines, one per watch
}

interface JobRun {
  calls: string[];
  fs: string;
  staged: boolean;
  warned: string[];
  state: string;
  feed: [string, string, boolean][];
  tmp: string;
  saves: Progress[];
}

const SWITCH = ['stop', 'docker ps', 'systemctl', 'rsync --delete', 'umount', 'umount', 'fstab', 'mount', 'start'];

async function job({
  rsyncRcs = [],
  avail = 100 * GIB,
  hostFrees = [],
  busy = [],
  locked = 0,
  state,
  staged = false,
  lacks = [],
  tmp: earlier,
  progress = [],
}: Job = {}): Promise<JobRun> {
  const tmp = earlier ?? temp();
  const img = `${tmp}/sara.img`;
  const mnt = `${tmp}/mnt`;
  mkdirSync(mnt, { recursive: true });
  mkdirSync(`${tmp}/proc`, { recursive: true }); // no process mounts the disk elsewhere
  if (earlier === undefined) writeFileSync(img, 'ext4');
  if (staged !== false) writeFileSync(`${img}.btrfs`, staged === true ? 'btrfs' : staged);
  const u: Unit = { name: 'sara', image: img, mount: mnt, size: '1g', stacks: ['agentlab-agent-sara'] };
  const cfg = perPerson({}, tmp);
  for (const a of cfg.agents) a.path = `${mnt}/${a.id}`; // on its disk, as the config resolves it
  if (state) saveProgress(cfg, 'sara', { state, at: 0, why: '', data: 0, started: 0 });
  const mounted = new Set([mnt]);
  const calls: string[] = [];
  const rcs = [...rsyncRcs];
  const states = ['running', 'running', 'exited'];
  const frees = [...hostFrees];
  const answers = [...busy];
  let locks = locked;
  const saves: Progress[] = [];
  const lines = [...progress];
  const ticks: (() => void)[] = []; // each copy's: one per watch
  const real = Util.make();

  const fake = utilWith({
    run: fakeRun((cmd): Answer => {
      const name = cmd[0] === 'docker' ? cmd.slice(0, 2).join(' ') : (cmd[0] ?? '');
      // what the filesystem is: the image's content
      if (name === 'blkid') {
        const path = cmd.at(-1) ?? '';
        return existsSync(path) ? [0, readFileSync(path, 'utf8')] : [2, ''];
      }
      if (name === 'losetup') return [0, '']; // no image is attached
      if (name === 'mkfs.btrfs') {
        calls.push('mkfs');
        writeFileSync(cmd.at(-1) ?? '', 'btrfs');
        return [0, ''];
      }
      calls.push(name);
      if (name === 'mount') mounted.add(cmd.at(-1) ?? '');
      if (name === 'umount') mounted.delete(cmd.at(-1) ?? '');
      return [0, ''];
    }),
    which: (t) => Effect.succeed(lacks.includes(t) ? null : `/usr/bin/${t}`),
    isMount: (p) => Effect.sync(() => mounted.has(p)),
    sleep: (seconds) =>
      Effect.sync(() => {
        if (seconds === WATCH_S) for (const tick of ticks) tick();
      }),
    writeJson: (path, data, indent, mode) =>
      Effect.suspend(() => {
        if (path.endsWith('/state/convert-sara.json')) saves.push({ ...(data as Progress) });
        return real.writeJson(path, data, indent, mode);
      }),
  });
  const deploy = deployWith({
    stackContainers: () => Effect.sync(() => [{ state: states.shift() ?? 'exited' } as never]),
    stop: () => Effect.sync(() => void calls.push('stop')),
    start: () => Effect.sync(() => void calls.push('start')),
    agentBusy: () => Effect.sync(() => answers.shift() ?? false),
  });
  let checks = 0;
  // the host (tmp): 200 GiB, so a 30 GiB reserve; the agent disk holds 10 GiB
  const disks: StorageDisks = {
    ...disksWith(fake, deploy, `${tmp}/proc`),
    units: () => Effect.succeed([u]),
    usage: (path) =>
      Effect.sync(() => {
        if (path === tmp) checks += 1;
        const free = path === tmp && checks > 1 && frees.length ? (frees.shift() ?? avail) : avail; // the first: before copying
        return { size: 200 * GIB, used: 10 * GIB, avail: free };
      }),
    fstabBtrfs: () => Effect.sync(() => void calls.push('fstab')),
  };
  const copier: StorageCopier = {
    copy: (cmd) =>
      Effect.sync(() => {
        calls.push(cmd.includes('--delete') ? 'rsync --delete' : 'rsync');
        const out = [...lines];
        lines.length = 0; // the first copy's
        const rc = rcs.shift() ?? 0;
        let rounds = Math.max(frees.length, progress.length);
        let exit: (code: number) => void = () => undefined;
        const exited = new Promise<number>((done) => {
          exit = done;
        });
        if (rounds <= 0) exit(rc);
        else {
          ticks.push(() => {
            rounds -= 1;
            if (rounds <= 0) exit(rc);
          });
        }
        return {
          exited,
          kill: () => {
            exit(-9);
          },
          lines: (onLine) => {
            for (const l of out) onLine(l);
            return Promise.resolve();
          },
          errors: () => Promise.resolve(''),
        };
      }),
  };
  const lock: LockApi = {
    ...Lock.make(),
    openLock: () => Effect.succeed(99), // never the host's real change lock
    tryExclusive: () =>
      Effect.sync(() => {
        if (locks <= 0) return true;
        locks -= 1;
        return false;
      }),
    record: () => Effect.void,
    close: () => Effect.void,
  };
  const stopHost = hostEvents(tmp);
  const events = StorageEventsService.make();
  const convert = StorageConvertService.make(fake, disks, events);
  const running = StorageJobService.make(
    fake,
    lock,
    disks,
    StorageShrinkService.make(fake, disks, deploy),
    StorageStagedService.make(fake, disks, copier),
    convert,
    deploy,
  );
  OUT.warnings = [];
  try {
    await Effect.runPromise(running.job(cfg, 'sara'));
  } finally {
    await stopHost();
  }
  const warned = [...OUT.warnings];
  let feed: [string, string, boolean][] = [];
  try {
    feed = readFileSync(`${tmp}/hub/watch/events.jsonl`, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { title: string; detail: string; ok: boolean })
      .map((e) => [e.title.replace(/^sara disk/, ''), e.detail, e.ok]);
  } catch {
    // no events
  }
  return {
    calls,
    fs: readFileSync(img, 'utf8'),
    staged: existsSync(`${img}.btrfs`),
    warned,
    state: (await Effect.runPromise(convert.progress(cfg, 'sara')))?.state ?? '',
    feed,
    tmp,
    saves,
  };
}

describe('DiskSizes: the conversion job', () => {
  test('it copies while the agents work, and stops them only for the last changes', async () => {
    const got = await job();
    expect(got.calls).toEqual(['mkfs', 'modprobe', 'mount', 'chattr', 'chattr', 'rsync', 'rsync', ...SWITCH]);
    expect([got.fs, got.staged, got.warned, got.state]).toEqual(['btrfs', false, [], 'done']);
    // each a line on the hub
    expect(got.feed.map(([title]) => title.split(' (')[0]?.split(';')[0])).toEqual([
      ': copying to btrfs',
      ': copied',
      ': switching to btrfs',
      ' is btrfs now',
    ]);
    expect(got.feed.at(-1)?.[1]).toBe('10 GiB on ext4, 10 GiB on btrfs (compressed)');
  });

  test('busy agents are waited for with catch-up passes, and never stopped mid-turn', async () => {
    const got = await job({ busy: Array.from({ length: 61 }, () => true) }); // busy past CATCH_UP_S: a catch-up pass, then idle
    expect(got.calls).toEqual(['mkfs', 'modprobe', 'mount', 'chattr', 'chattr', 'rsync', 'rsync', 'rsync', ...SWITCH]);
    expect(got.state).toBe('done');
  });

  test('a turn or another change starting before the switch sends it back to waiting', async () => {
    const got = await job({ busy: [false, true], locked: 1 }); // a turn began after the last pass; then an apply held the lock
    expect(got.calls.filter((c) => c === 'stop').length).toBe(1); // nobody stopped until the third try
    expect(got.calls.slice(0, 9)).toEqual([
      'mkfs',
      'modprobe',
      'mount',
      'chattr',
      'chattr',
      'rsync',
      'rsync',
      'rsync',
      'rsync',
    ]);
    expect(got.state).toBe('done');
  });

  test('a failed last copy brings the agents back on ext4, and keeps the copy for next time', async () => {
    const got = await job({ rsyncRcs: [0, 0, 23] });
    expect(got.calls.slice(-2)).toEqual(['rsync --delete', 'start']); // the ext4 disk was never unmounted
    expect([got.fs, got.staged, got.state]).toEqual(['ext4', true, 'paused']);
    expect(got.warned[0]).toContain('conversion paused: copying');
  });

  test('a failed first copy stops nobody', async () => {
    const got = await job({ rsyncRcs: [23] });
    expect(got.calls).not.toContain('stop');
    expect([got.fs, got.state]).toEqual(['ext4', 'paused']);
    expect((await job({ rsyncRcs: [24] })).fs).toBe('btrfs'); // a file gone mid live copy is fine
  });

  test('no room on the host for the copy changes nothing', async () => {
    const got = await job({ avail: 35 * GIB }); // 11 GiB to copy would leave 24: under the 30 GiB reserve
    expect([got.calls, got.fs, got.state]).toEqual([[], 'ext4', 'paused']);
    expect(got.warned[0]).toContain('needs room for a copy of 10 GiB and still its reserve (30 GiB)');
  });

  test('a host filling up mid-copy stops it at the reserve, and gives the space back', async () => {
    const got = await job({ hostFrees: [80 * GIB, 40 * GIB, 30 * GIB] }); // other agents write too
    expect([got.fs, got.staged, got.state]).toEqual(['ext4', false, 'paused']); // dropped at once
    expect(got.calls).not.toContain('stop');
    expect(got.warned[0]).toContain('the host came down to its reserve (30 GiB free)');
  });

  test('a job that comes back to its copy only catches up', async () => {
    const got = await job({ state: 'paused', staged: true }); // paused (a reboot): its copy so far is kept
    expect(got.calls).toEqual(['modprobe', 'mount', 'chattr', 'chattr', 'rsync', 'rsync', ...SWITCH]); // no new image
    expect(got.state).toBe('done');
  });

  test('without btrfs-progs nothing starts until it is installed', async () => {
    // an earlier attempt's mkfs.btrfs failed, leaving a half-made image and a paused state
    const got = await job({ state: 'paused', staged: '', lacks: ['mkfs.btrfs', 'btrfs'] });
    expect([got.calls, got.fs, got.staged, got.state]).toEqual([[], 'ext4', false, 'blocked']);
    expect(got.feed.length).toBe(1);
    const [title, detail, ok] = got.feed[0] ?? [];
    expect(title).toBe(': btrfs conversion waits for btrfs-progs (not installed yet; nothing was copied)');
    expect(detail).toContain('the next agentctl update or apply installs it');
    expect(ok).toBe(true); // waiting for a fix, not a failure
    const again = await job({ lacks: ['mkfs.btrfs'], tmp: got.tmp }); // the next apply, still without it
    expect([again.calls, again.state, again.feed.length]).toEqual([[], 'blocked', 1]); // told once
    const done = await job({ tmp: got.tmp }); // installed: it starts by itself
    expect([done.fs, done.state]).toEqual(['btrfs', 'done']);
    expect(done.calls.slice(0, 3)).toEqual(['mkfs', 'modprobe', 'mount']);
  });

  test('only a half-made image is cleaned up', async () => {
    const kept = await job({ state: 'paused', staged: true, lacks: ['btrfs'] }); // a btrfs copy so far stays for later
    expect([kept.fs, kept.staged, kept.state]).toEqual(['ext4', true, 'blocked']);
    const tmp = temp();
    const s = stageOf({ name: 'sara', image: `${tmp}/sara.img`, mount: `${tmp}/mnt`, size: '', stacks: [] });
    writeFileSync(s.old, ''); // even a live disk blkid can't read is never touched
    writeFileSync(s.image, '');
    let mountedNow = true;
    const fake = utilWith({
      run: fakeRun(() => [2, '']), // blkid reads nothing
      isMount: () => Effect.sync(() => mountedNow),
    });
    const staged = StorageStagedService.make(fake, disksWith(fake), { copy: () => Effect.die('never copies') });
    await Effect.runPromise(staged.discardUnmade(s)); // mounted: in use, left alone
    expect(existsSync(s.image)).toBe(true);
    mountedNow = false;
    await Effect.runPromise(staged.discardUnmade(s));
    expect([existsSync(s.image), existsSync(s.old)]).toEqual([false, true]);
  });
});
