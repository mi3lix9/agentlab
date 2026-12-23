// Ported from cli/tests/test_cli.py: Init, ConfigEdit, RemoveNetwork and HostsFile.
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Effect } from 'effect';
import { chmodSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Config } from '#agentctl/src/core/config.ts';
import { StacksDeployService, type StacksCoolify, type StacksImages } from '#agentctl/src/features/stacks/index.ts';
import { NetworkHostsService } from '#agentctl/src/features/network/index.ts';
import { BEGIN } from '#agentctl/src/features/network/utils/hostsfile.ts';
import { SetupInitService } from '#agentctl/src/features/setup/init.service.ts';
import type { EditResult, Group, InitResult } from '#agentctl/src/features/setup/utils/init.ts';
import { Failed, LAUNCHER, Needs, OUT, Plan, type TimeoutExpired } from '#agentctl/src/core/util.ts';
import { SUDO_LIMITED } from '#agentctl/src/features/privileges/index.ts';
import { BASE, EXAMPLE, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';

const IS_ROOT = process.getuid?.() === 0;

afterEach(() => {
  mock.restore();
  quiet();
});

// The init service over a util whose commands `run` answers.
const initWith = (run?: ReturnType<typeof fakeRun>) => {
  const fake = utilWith(run ? { run } : {});
  return SetupInitService.make(fake, Config.make(fake));
};

async function failure<A, E extends Error>(effect: Effect.Effect<A, E>): Promise<E> {
  return Effect.runPromise(Effect.flip(effect));
}

describe('Init', () => {
  let tmp: string;
  let done: () => void;
  let etc: string;
  let bin: string;
  let groups: Record<string, Group>;
  let ran: string[][];
  let init: ReturnType<typeof initWith>;

  beforeEach(() => {
    [tmp, done] = tempDir();
    etc = `${tmp}/etc/agentlab/cluster.toml`;
    bin = `${tmp}/bin`;
    groups = {};
    ran = [];
    init = initWith(
      fakeRun((cmd) => {
        if (cmd[0] === 'groupadd') groups[cmd.at(-1) ?? ''] = { gid: 1234, members: [] };
        if (cmd[0] === 'usermod') groups[cmd[2] ?? '']?.members.push(cmd[3] ?? '');
        return [0, ''];
      }, ran),
    );
    quiet();
  });
  afterEach(() => {
    done();
  });

  const runInit = (): Promise<InitResult> =>
    Effect.runPromise(
      init.init(etc, { binDir: bin, user: 'sam', get: (name) => Effect.succeed(groups[name] ?? null) }),
    );

  test.skipIf(!IS_ROOT)('the first run links, makes the group and starts the config', async () => {
    const result = await runInit();
    expect(readlinkSync(`${bin}/agentctl`)).toBe(LAUNCHER);
    expect(ran).toContainEqual(['groupadd', '--system', 'agentlab']);
    expect(ran).toContainEqual(['usermod', '-aG', 'agentlab', 'sam']);
    expect(readFileSync(etc, 'utf8')).toBe(readFileSync(EXAMPLE, 'utf8'));
    expect(statSync(etc).mode & 0o777).toBe(0o640);
    expect(result.next[0]).toContain('newgrp');
  });

  test.skipIf(!IS_ROOT)('a rerun changes nothing and never overwrites the config', async () => {
    await runInit();
    writeFileSync(etc, '# mine\n');
    const g = groups['agentlab'];
    if (g) g.gid = statSync(etc).gid;
    ran.length = 0;
    quiet();
    const result = await runInit();
    expect(ran).toEqual([]);
    expect(OUT.changes).toEqual([]);
    expect(readFileSync(etc, 'utf8')).toBe('# mine\n');
    expect(result.next[0]).not.toContain('newgrp');
  });

  test.skipIf(!IS_ROOT)('a config placed before init gets the group but keeps its content', async () => {
    mkdirSync(dirname(etc), { recursive: true });
    writeFileSync(etc, '# placed by hand\n');
    chmodSync(etc, 0o600);
    await runInit();
    expect(statSync(etc).mode & 0o777).toBe(0o640);
    expect([statSync(etc).uid, statSync(etc).gid]).toEqual([0, 1234]);
    expect(readFileSync(etc, 'utf8')).toBe('# placed by hand\n');
  });

  test('it refuses to replace a real file on PATH', async () => {
    mkdirSync(bin);
    writeFileSync(`${bin}/agentctl`, 'something else');
    await failure(init.init(etc, { binDir: bin, user: 'sam', get: (name) => Effect.succeed(groups[name] ?? null) }));
  });
});

describe('ConfigEdit', () => {
  let tmp: string;
  let done: () => void;
  let path: string;
  let good: string;

  beforeEach(() => {
    [tmp, done] = tempDir();
    path = `${tmp}/cluster.toml`;
    good = BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`);
    writeFileSync(path, good);
    quiet();
  });
  afterEach(() => {
    done();
  });

  // The editor writes `text` into the file it was given.
  const edit = (text: string): Effect.Effect<EditResult, Failed | TimeoutExpired> =>
    initWith().edit(path, {
      editor: 'nano',
      isatty: true,
      runner: (cmd) =>
        Effect.sync((): [number, string] => {
          writeFileSync(cmd.at(-1) ?? '', text);
          return [0, ''];
        }),
    });

  test('a valid edit is checked', async () => {
    expect((await Effect.runPromise(edit(good))).agents).toBe(2);
  });

  test('an invalid edit fails with the error', async () => {
    expect((await failure(edit(`${good}\n[mystery]\n`))).message).toContain('unknown section [mystery]');
  });

  test('it needs a terminal', async () => {
    expect(await failure(initWith().edit(path, { isatty: false }))).toBeInstanceOf(Needs);
  });

  describe('through sudo', () => {
    afterEach(() => {
      delete process.env[SUDO_LIMITED];
    });

    // `config edit` as root (sudo's own env_reset drops VISUAL and EDITOR, so the editor is nano): what the runner got
    const editAsRoot = async (): Promise<{ ran: string[][]; error: Error | undefined }> => {
      const fake = utilWith({ isRoot: Effect.succeed(true) });
      const ran: string[][] = [];
      const edited = SetupInitService.make(fake, Config.make(fake)).edit(path, {
        editor: 'nano',
        isatty: true,
        runner: (cmd) =>
          Effect.sync((): [number, string] => {
            ran.push(cmd);
            return [0, ''];
          }),
      });
      const error = await Effect.runPromise(Effect.flip(edited).pipe(Effect.option));
      return { ran, error: error._tag === 'Some' ? error.value : undefined };
    };

    test('a limited sudo caller gets no editor as root: they are pointed to sudoedit and apply', async () => {
      process.env[SUDO_LIMITED] = '1';
      const { ran, error } = await editAsRoot();
      expect(ran).toEqual([]);
      expect(error).toBeInstanceOf(Failed);
      expect(error?.message).toContain(`sudoedit ${path}`);
      expect(error?.message).toContain('sudo agentctl apply');
    });

    test('root without sudo, and a caller with full sudo (the launcher sets nothing), edit as before', async () => {
      const { ran, error } = await editAsRoot();
      expect(error).toBeUndefined();
      expect(ran).toEqual([['sh', '-c', 'nano "$1"', 'editor', path]]);
    });

    test('a limited sudo caller who is not root (sudoedit runs the editor as them) is not refused', async () => {
      process.env[SUDO_LIMITED] = '1';
      const fake = utilWith({ isRoot: Effect.succeed(false) });
      const ran: string[][] = [];
      await Effect.runPromise(
        SetupInitService.make(fake, Config.make(fake)).edit(path, {
          editor: 'nano',
          isatty: true,
          runner: (cmd) =>
            Effect.sync((): [number, string] => {
              ran.push(cmd);
              return [0, ''];
            }),
        }),
      );
      expect(ran.length).toBe(1);
    });
  });
});

describe('RemoveNetwork', () => {
  test('it retries while a stack deleted in the background is still attached', async () => {
    const answers: [number, string][] = [
      [1, 'has active endpoints'],
      [0, ''],
    ];
    const rms: string[][] = [];
    const fake = utilWith({
      run: fakeRun((cmd) => {
        if (cmd.slice(0, 3).join(' ') === 'docker network inspect')
          return [0, JSON.stringify([{ Containers: { abc: {} } }])];
        if (cmd.slice(0, 3).join(' ') === 'docker network rm') {
          rms.push(cmd);
          return answers.shift() ?? [0, ''];
        }
        return [0, ''];
      }),
      sleep: () => Effect.void,
    });
    const deploy = StacksDeployService.make(fake, {} as StacksCoolify, {} as StacksImages);
    await Effect.runPromise(deploy.disconnectAndRemove('agentlab-x', 20));
    expect(rms).toHaveLength(2);
  });
});

describe('ConfigKeeping', () => {
  test('an edit of cluster.toml keeps its mode and group, so the agentlab group still reads it', () => {
    const [tmp, done] = tempDir();
    try {
      const path = join(tmp, 'cluster.toml');
      writeFileSync(path, '[cluster]\n');
      chmodSync(path, 0o640);
      const before = statSync(path);
      expect(Effect.runSync(utilWith().editKeeping(path, '[cluster]\nname = "x"\n'))).toBe(true);
      expect(Effect.runSync(utilWith().editKeeping(path, '[cluster]\nname = "x"\n'))).toBe(false);
      const after = statSync(path);
      expect([after.mode & 0o7777, after.uid, after.gid]).toEqual([0o640, before.uid, before.gid]);
      expect(after.ino).not.toBe(before.ino); // written atomically, never in place
    } finally {
      done();
    }
  });
});

describe('HostsFile', () => {
  test('the block is added, replaced and removed, keeping everything else', async () => {
    const [tmp, done] = tempDir();
    try {
      const path = join(tmp, 'hosts');
      writeFileSync(path, '127.0.0.1 localhost\n::1 localhost');
      const names = ['agents.example.com', 'agents-hub.example.com'];
      quiet();
      const fake = utilWith();
      const hosts = NetworkHostsService.make(fake);
      await Effect.runPromise(hosts.ensure(names, new Plan(false, fake), path));
      await Effect.runPromise(hosts.ensure(names, new Plan(false, fake), path));
      const text = readFileSync(path, 'utf8');
      expect(text).toStartWith('127.0.0.1 localhost\n::1 localhost\n');
      expect(text.split(BEGIN)).toHaveLength(2);
      expect(text).toContain('127.0.0.1 agents-hub.example.com\n');
      await Effect.runPromise(hosts.ensure([], new Plan(false, fake), path));
      expect(readFileSync(path, 'utf8')).toBe('127.0.0.1 localhost\n::1 localhost\n');
    } finally {
      done();
    }
  });
});
