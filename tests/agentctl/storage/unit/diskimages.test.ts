// Ported from cli/tests/test_cli.py: UnusedDisks (`agentctl disk list | remove`: a person's disk outlives their last
// agent until someone removes it).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import type { Cluster } from '#agentctl/src/core/config.ts';
import {
  StorageDiskimagesService,
  StorageEventsService,
  type StorageDisks,
} from '#agentctl/src/features/storage/index.ts';
import { Needs } from '#agentctl/src/core/util.ts';
import { SUDO_LIMITED } from '#agentctl/src/features/privileges/index.ts';
import { hostEvents, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';

let tmp: string;
let done: () => void;
let stopHost: () => Promise<void>;
let cfg: Cluster;

beforeEach(() => {
  [tmp, done] = tempDir();
  stopHost = hostEvents(tmp);
  cfg = resolve(undefined, { storage__mode: 'per-person', storage__person_size: '60g' });
  cfg.data = tmp;
  mkdirSync(`${tmp}/disks`);
  for (const name of ['sara-example-com', 'alex-example-org']) {
    const fd = openSync(`${tmp}/disks/${name}.img`, 'w');
    ftruncateSync(fd, 60 * 2 ** 30); // sparse: 60 GiB to `ls`
    writeSync(fd, Buffer.alloc(2 ** 20, 'x'), 0, 2 ** 20, 0); // 1 MiB really written
    closeSync(fd);
  }
  quiet();
});

afterEach(async () => {
  delete process.env[SUDO_LIMITED];
  await stopHost();
  done();
  quiet();
});

interface Remove {
  mounted?: boolean;
  attached?: string | null;
  busy?: string;
  yes?: boolean;
  dry?: boolean;
  archive?: string | null;
  root?: boolean; // run as root (the real answer otherwise)
}

async function remove(
  name = 'alex-example-org',
  { mounted = false, attached = null, busy = '', yes = false, dry = false, archive = null, root }: Remove = {},
): Promise<string[]> {
  const calls: string[] = [];
  const real = utilWith();
  // a real `mv` (it moves the image), every other command answered here and kept in `calls`
  const run = fakeRun((cmd) => {
    calls.push(cmd.join(' '));
    return cmd[0] === 'fuser' && busy ? [0, busy] : [1, ''];
  });
  const util = utilWith({
    run: (cmd, opts) => (cmd[0] === 'mv' ? real.run(cmd, opts) : run(cmd, opts)),
    isMount: () => Effect.succeed(mounted),
    needRoot: () => Effect.void,
    ...(root === undefined ? {} : { isRoot: Effect.succeed(root) }),
  });
  const disks = {
    loopDevice: () => Effect.succeed(attached),
    unmount: (mnt: string) => Effect.sync(() => void calls.push(`unmount ${mnt}`)),
  } as unknown as StorageDisks;
  const service = StorageDiskimagesService.make(util, disks, StorageEventsService.make());
  await Effect.runPromise(service.remove(cfg, name, yes, dry, archive));
  return calls;
}

// the service over the real files and a util that finds nothing mounted
const images = (): ReturnType<typeof StorageDiskimagesService.make> =>
  StorageDiskimagesService.make(utilWith(), {} as StorageDisks, StorageEventsService.make());

function feed(): [string, boolean][] {
  return readFileSync(`${tmp}/hub/watch/events.jsonl`, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { title: string; ok: boolean })
    .map((e) => [e.title, e.ok]);
}

describe('UnusedDisks', () => {
  test('each image says its real size and who uses it', async () => {
    const service = images();
    const rows = Object.fromEntries((await Effect.runPromise(service.listing(cfg))).map((i) => [i.person, i]));
    expect(rows['sara-example-com']?.agents).toEqual(['sara']);
    expect(rows['alex-example-org']?.agents).toEqual([]); // nobody's: their last agent was removed
    expect(rows['alex-example-org']?.size).toBe(60 * 2 ** 30);
    expect(rows['alex-example-org']?.real ?? Infinity).toBeLessThan(2 * 2 ** 20); // what it takes, not what `ls` says
    expect((await Effect.runPromise(service.orphans(cfg))).map((i) => i.person)).toEqual(['alex-example-org']);
  });

  test('an unused disk is deleted only when asked, and free', async () => {
    const img = `${tmp}/disks/alex-example-org.img`;
    await remove(undefined, { dry: true });
    expect(remove()).rejects.toBeInstanceOf(Needs); // no --yes
    expect(existsSync(img)).toBe(true);
    expect(remove(undefined, { mounted: true, busy: '4242', yes: true })).rejects.toThrow(/in use .pids 4242./);
    expect(remove(undefined, { attached: '/dev/loop7', yes: true })).rejects.toThrow(/still attached to a loop device/);
    expect(existsSync(img)).toBe(true); // refused: nothing touched
    expect(feed().at(-1)).toEqual(['alex-example-org disk not removed', false]);
    const calls = await remove(undefined, { mounted: true, yes: true }); // left mounted by its last agent, nothing open on it
    expect(calls).toContain(`unmount ${tmp}/people/alex-example-org`);
    expect(existsSync(img)).toBe(false);
    expect(feed().at(-1)).toEqual(['alex-example-org disk deleted', true]);
  });

  test('a disk in use is never removed', () => {
    expect(remove('sara-example-com', { yes: true })).rejects.toThrow(/used by sara: remove those agents first/);
    expect(remove('nobody', { yes: true })).rejects.toThrow(/no disk image/);
    expect(existsSync(`${tmp}/disks/sara-example-com.img`)).toBe(true);
  });

  test('archive moves it instead', async () => {
    await remove(undefined, { yes: true, archive: `${tmp}/archive` });
    const kept = readdirSync(`${tmp}/archive`);
    expect(kept.length).toBe(1);
    expect(kept[0]).toMatch(/^alex-example-org-\d{8}-\d{6}\.img$/);
    expect(existsSync(`${tmp}/disks/alex-example-org.img`)).toBe(false);
  });

  test('through a limited sudo, an archive folder others can change is refused and nothing moves', async () => {
    chmodSync(tmp, 0o777); // anyone may make or swap what is inside, and no sticky bit
    process.env[SUDO_LIMITED] = '1';
    const archive = `${tmp}/archive`;
    const refused = await remove(undefined, { yes: true, archive, root: true }).catch((e: unknown) => e);
    expect(String(refused)).toContain(`the archive folder ${archive} can be changed by someone other than root`);
    expect(existsSync(`${tmp}/disks/alex-example-org.img`)).toBe(true);
    expect(existsSync(archive)).toBe(false);
    // not set (root without sudo, a caller with full sudo): the same call archives it
    delete process.env[SUDO_LIMITED];
    await remove(undefined, { yes: true, archive, root: true });
    expect(readdirSync(archive).length).toBe(1);
  });
});
