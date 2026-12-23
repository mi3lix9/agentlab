// Ported from cli/tests/test_cli.py: Migration's operational cases (isolation, Coolify, backups, the change lock,
// adopting signed-in agents).
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { Effect, Layer } from 'effect';
import { Lock } from '#agentctl/src/core/lock.ts';
import { Failed, OUT, Plan, TimeoutExpired, Util, LOCK_HOLDER_ENV, type UtilApi } from '#agentctl/src/core/util.ts';
import {
  backup,
  BackupsCopyService,
  BackupsRunService,
  BackupsSetsService,
} from '#agentctl/src/features/backups/index.ts';
import type { StacksDeploy, StacksQueues } from '#agentctl/src/features/stacks/index.ts';
import type { Fetch } from '#agentctl/src/features/stacks/utils/coolify.ts';
import { oneAtATime, parseArgs } from '#agentctl/src/main.ts';
import { applyWith } from '#tests/agentctl/support/applysteps.ts';
import { BASE, ONE, quiet, REPO, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeLock, fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { stacksOver } from '#tests/agentctl/support/stacks.ts';
import { columnValues, holdLock, makeDatabase, walWriter } from '#tests/agentctl/support/sqlite.ts';

beforeAll(() => {
  quiet();
});

afterEach(() => {
  quiet();
});

// The backups' services over a fake host.
function backupsOver(util: UtilApi) {
  const stacks = stacksOver(util);
  const copy = BackupsCopyService.make(util, stacks.deploy, stacks.queues);
  const sets = BackupsSetsService.make(util);
  const run = BackupsRunService.make(util, copy, sets, stacks.deploy);
  return { copy, sets, run };
}

const quietHost = (): UtilApi => utilWith({ run: fakeRun(() => undefined) });

// oneAtATime over the real lock file at `path` (the change lock's own flock), with a real clock
const lockedAt = (argv: string[], waitS: number, path: string) =>
  Effect.runPromise(
    oneAtATime(parseArgs(argv), argv, waitS, path).pipe(
      Effect.provide(Layer.mergeAll(Layer.succeed(Util, Util.make()), Layer.succeed(Lock, Lock.make()))),
    ),
  );

describe('Migration (operations)', () => {
  test('apply takes agents off extra networks', async () => {
    const cfg = resolve(ONE);
    const fake = utilWith({
      run: fakeRun((cmd) => {
        if (cmd[0] === 'docker' && cmd[1] === 'ps') {
          return [0, cmd.includes('label=com.docker.compose.project=agentlab-agent-sara') ? 'c1' : ''];
        }
        return [0, `running ${JSON.stringify({ 'agentlab-sara': {}, coolifyuuid: {} })}`];
      }),
    });
    await Effect.runPromise(stacksOver(fake).deploy.isolate(cfg, new Plan(true, fake)));
    expect(OUT.changes.map((c) => c.command)).toEqual([['docker', 'network', 'disconnect', 'coolifyuuid', 'c1']]);
  });

  test('a container being removed is waited out, and its successor is the one connected', async () => {
    const cfg = resolve(ONE);
    let replaced = false;
    const fake = utilWith({
      run: fakeRun((cmd) => {
        if (cmd[0] === 'docker' && cmd[1] === 'ps') return [0, replaced ? 'new' : 'old'];
        if (cmd.at(-1) === 'old') {
          replaced = true;
          return [0, 'removing {}'];
        }
        return [0, 'running {}'];
      }),
      sleep: () => Effect.void,
    });
    expect(await Effect.runPromise(stacksOver(fake).deploy.serviceNetworks(cfg, 'agentlab-core', 'hub'))).toEqual([
      ['new', {}],
    ]);
  });

  test("Coolify's plain-text answers", async () => {
    const [d, done] = tempDir();
    try {
      writeFileSync(`${d}/coolify.token`, 't');
      const cfg = resolve(BASE, { coolify__token_file: `${d}/coolify.token` });
      const { coolify } = stacksOver(quietHost());
      const answer =
        (body: string): Fetch =>
        () =>
          Promise.resolve(new Response(body));
      expect(await Effect.runPromise(coolify.api(cfg, answer('4.5.3')).call('GET', '/version'))).toBe('4.5.3');
      expect(await Effect.runPromise(coolify.api(cfg, answer('[{"uuid": "u"}]')).call('GET', '/servers'))).toEqual([
        { uuid: 'u' },
      ]);
    } finally {
      done();
    }
  });

  test('backups keep the hub state', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = resolve(ONE, { cluster__data: d });
      mkdirSync(`${d}/hub/data`, { recursive: true });
      writeFileSync(`${d}/hub/data/notify.json`, '{"device": "x"}');
      const t3 = `${cfg.agents[0]?.path ?? ''}/home/.t3/userdata`;
      mkdirSync(t3, { recursive: true });
      makeDatabase(`${t3}/statev2.sqlite`, 't', [1]);
      writeFileSync(`${d}/cluster.toml`, ONE);
      const out = await Effect.runPromise(
        backupsOver(quietHost()).run.runBackup(cfg, `${d}/cluster.toml`, new Date(2026, 0, 2)),
      );
      expect(out.databases).toBe(1);
      expect(JSON.parse(readFileSync(`${d}/backups/2026-01-02/hub/notify.json`, 'utf8'))).toEqual({ device: 'x' });
    } finally {
      done();
    }
  });

  test('backups keep the secrets, state and bark folders, owner only', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = resolve(ONE, { cluster__data: d });
      for (const [name, file] of [
        ['secrets', 'tokens/gate.key'],
        ['state', 'host.json'],
        ['bark', 'bark.db.json'],
      ] as const) {
        mkdirSync(dirname(`${d}/${name}/${file}`), { recursive: true });
        writeFileSync(`${d}/${name}/${file}`, name, { mode: 0o644 });
      }
      symlinkSync('/etc/hostname', `${d}/secrets/link`);
      writeFileSync(`${d}/cluster.toml`, ONE);
      await Effect.runPromise(backupsOver(quietHost()).run.runBackup(cfg, `${d}/cluster.toml`, new Date(2026, 0, 2)));
      const set = `${d}/backups/2026-01-02`;
      expect(readFileSync(`${set}/secrets/tokens/gate.key`, 'utf8')).toBe('secrets');
      expect(readFileSync(`${set}/state/host.json`, 'utf8')).toBe('state');
      expect(readFileSync(`${set}/bark/bark.db.json`, 'utf8')).toBe('bark');
      expect(existsSync(`${set}/secrets/link`)).toBe(false);
      for (const p of ['secrets', 'secrets/tokens', 'state', 'bark'])
        expect(statSync(`${set}/${p}`).mode & 0o777).toBe(0o700);
      for (const p of ['secrets/tokens/gate.key', 'state/host.json', 'bark/bark.db.json']) {
        expect(statSync(`${set}/${p}`).mode & 0o777).toBe(0o600);
      }
    } finally {
      done();
    }
  });

  test('backups are kept under their cap: the oldest sets go first, the newest always stays', () => {
    const [d, done] = tempDir();
    try {
      const cfg = resolve(ONE, { cluster__data: d });
      const { sets } = backupsOver(quietHost());
      const set = (date: string): void => {
        mkdirSync(`${d}/backups/${date}`, { recursive: true });
        writeFileSync(`${d}/backups/${date}/state.sqlite`, Buffer.alloc(100 * 1024, 1));
      };
      for (const date of ['2026-01-01', '2026-01-02', '2026-01-03']) set(date);
      mkdirSync(`${d}/backups/notes`); // not a set: never counted or removed
      const one = Effect.runSync(sets.setSizes(cfg))[0]?.[1] ?? 0;
      expect(one).toBeGreaterThanOrEqual(100 * 1024);
      const fits = Effect.runSync(sets.capBackups(cfg, 2.5 * one));
      expect(fits.gone.map(([date]) => date)).toEqual(['2026-01-01']);
      expect(backup.newestTooBig(fits)).toBe('');
      expect(readdirSync(`${d}/backups`).sort()).toEqual(['2026-01-02', '2026-01-03', 'notes']);
      const tight = Effect.runSync(sets.capBackups(cfg, one / 2));
      expect(tight.gone.map(([date]) => date)).toEqual(['2026-01-02']);
      expect(readdirSync(`${d}/backups`).sort()).toEqual(['2026-01-03', 'notes']);
      expect(backup.newestTooBig(tight)).toContain('the newest backup alone takes');
      expect(Effect.runSync(sets.capBackups(cfg, one / 2)).gone).toEqual([]);
      expect(backup.backupsCap(cfg)).toBeGreaterThan(0);
    } finally {
      done();
    }
  });

  test('backups skip empty files', () => {
    const [d, done] = tempDir();
    try {
      writeFileSync(`${d}/server-owner.sqlite`, ''); // T3's single-instance lock: 0 bytes
      writeFileSync(`${d}/state.sqlite`, 'SQLite format 3\0');
      expect(Effect.runSync(backupsOver(quietHost()).copy.databases(d))).toEqual(['state.sqlite']);
    } finally {
      done();
    }
  });

  test('a change stuck behind the lock gives up, naming the holder', async () => {
    const [d, done] = tempDir();
    try {
      const path = `${d}/lock`;
      writeFileSync(path, '4242 backup run\n');
      // the holder is another process: a child takes the lock and keeps it while this one tries
      const child = Bun.spawn(['setsid', 'flock', '-x', path, 'sh', '-c', `touch ${d}/held; sleep 30`]);
      try {
        for (let i = 0; i < 250 && !existsSync(`${d}/held`); i++) await Bun.sleep(20);
        const err = await lockedAt(['apply'], 0, path).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Failed);
        expect((err as Failed).message).toContain('pid 4242 (agentctl backup run)');
      } finally {
        process.kill(-child.pid, 'SIGKILL'); // its whole group: the shell holds the lock too
        await child.exited;
      }
      // the killed group lets go of the lock a moment after the child itself has exited
      const fd = await lockedAt(['apply'], 5, path);
      expect(fd).toBeNumber();
      expect(readFileSync(path, 'utf8').startsWith(`${process.pid} `)).toBe(true);
      await Effect.runPromise(Lock.make().letGo);
    } finally {
      done();
    }
  }, 20_000); // the second take may wait its 5 s for the lock

  test('a re-run its holder started takes it as it is, and one of any other process waits', async () => {
    const [d, done] = tempDir();
    try {
      const path = `${d}/lock`;
      const fd = await lockedAt(['apply'], 5, path);
      expect(fd).toBeNumber(); // this process holds the lock, as an update does while its pulled code runs
      const main = join(REPO, 'apps', 'agentctl', 'src', 'main.ts');
      const core = join(REPO, 'apps', 'agentctl', 'src', 'core');
      const script = (path: string): string => `
        import { Effect, Layer } from 'effect';
        import { oneAtATime, parseArgs } from ${JSON.stringify(main)};
        import { Lock } from ${JSON.stringify(join(core, 'lock.ts'))};
        import { Util } from ${JSON.stringify(join(core, 'util.ts'))};
        try {
          const got = await Effect.runPromise(
            oneAtATime(parseArgs(['apply']), ['apply'], 0, ${JSON.stringify(path)}).pipe(
              Effect.provide(Layer.mergeAll(Layer.succeed(Util, Util.make()), Layer.succeed(Lock, Lock.make()))),
            ),
          );
          console.log('took ' + String(got));
        } catch (e) { console.log('failed ' + (e as Error).message.slice(0, 20)); }
      `;
      const asChild = Bun.spawnSync([process.execPath, '-e', script(path)], { stdout: 'pipe' });
      expect(asChild.stdout.toString().trim()).toBe('took undefined'); // no wait, no second hold
      writeFileSync(path, `4242 other\n`); // another holder's pid: this child is no run of it
      const asOther = Bun.spawnSync([process.execPath, '-e', script(path)], { stdout: 'pipe' });
      expect(asOther.stdout.toString().trim()).toStartWith('failed gave up after 0 h');
      await Effect.runPromise(Lock.make().letGo);
    } finally {
      done();
    }
  }, 20_000);

  test("a command further down than the holder's direct child takes the lock as it is, told by the holder's pid", async () => {
    const [d, done] = tempDir();
    try {
      const path = `${d}/lock`;
      const fd = await lockedAt(['apply'], 5, path);
      expect(fd).toBeNumber();
      const main = join(REPO, 'apps', 'agentctl', 'src', 'main.ts');
      const core = join(REPO, 'apps', 'agentctl', 'src', 'core');
      // a grandchild (a rollback's reload under the pulled re-run): its parent is a shell, not the holder
      const script = `
        import { Effect, Layer } from 'effect';
        import { oneAtATime, parseArgs } from ${JSON.stringify(main)};
        import { Lock } from ${JSON.stringify(join(core, 'lock.ts'))};
        import { Util } from ${JSON.stringify(join(core, 'util.ts'))};
        try {
          const got = await Effect.runPromise(
            oneAtATime(parseArgs(['reload']), ['reload'], 0, ${JSON.stringify(path)}).pipe(
              Effect.provide(Layer.mergeAll(Layer.succeed(Util, Util.make()), Layer.succeed(Lock, Lock.make()))),
            ),
          );
          console.log('took ' + String(got));
        } catch (e) { console.log('failed ' + (e as Error).message.slice(0, 20)); }
      `;
      const grandchild = (holder: string): string =>
        Bun.spawnSync(['sh', '-c', `${JSON.stringify(process.execPath)} -e "$SCRIPT"; true`], {
          stdout: 'pipe',
          env: { ...process.env, SCRIPT: script, [LOCK_HOLDER_ENV]: holder },
        })
          .stdout.toString()
          .trim();
      expect(grandchild(String(process.pid))).toBe('took undefined');
      expect(grandchild('4242')).toStartWith('failed gave up after 0 h'); // another pid's name for the lock is no pass
      await Effect.runPromise(Lock.make().letGo);
    } finally {
      done();
    }
  }, 20_000);

  test('reads and dry runs never wait for the lock', async () => {
    for (const argv of [['status'], ['agent', 'list'], ['apply', '--dry-run'], ['storage', 'convert', 'pool']]) {
      const got = await Effect.runPromise(
        oneAtATime(parseArgs(argv), argv, 0, '/nonexistent/lock').pipe(
          Effect.provide(Layer.mergeAll(Layer.succeed(Util, utilWith()), Layer.succeed(Lock, fakeLock()))),
        ),
      );
      expect(got).toBeUndefined();
    }
  });

  test('a locked database fails its copy instead of hanging the backup', () => {
    const [d, done] = tempDir();
    try {
      const { copy } = backupsOver(utilWith());
      makeDatabase(`${d}/a.db`, 't', [1]);
      const release = holdLock(`${d}/a.db`, 't');
      const started = performance.now();
      expect(() => {
        Effect.runSync(copy.copyDb(d, 'a.db', `${d}/out/a.db`, 0.2));
      }).toThrow('gave up after 0.2 s');
      expect(performance.now() - started).toBeLessThan(5000);
      expect(readdirSync(`${d}/out`)).toEqual([]); // no half copy left behind
      release();
      Effect.runSync(copy.copyDb(d, 'a.db', `${d}/out/a.db`));
      expect(columnValues(`${d}/out/a.db`, 't', 'x')).toEqual([1]);
    } finally {
      done();
    }
  });

  test('every backup set is root-only through and through, the ones of earlier nights too', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = resolve(ONE, { cluster__data: d });
      mkdirSync(`${d}/hub/data/sub`, { recursive: true });
      writeFileSync(`${d}/hub/data/hub.db`, 'x', { mode: 0o644 });
      writeFileSync(`${d}/hub/data/sub/n.json`, '{}', { mode: 0o644 });
      writeFileSync(`${d}/cluster.toml`, ONE, { mode: 0o644 });
      const earlier = `${d}/backups/2026-01-01`; // made by an older agentctl: open to everyone
      mkdirSync(`${earlier}/hub`, { recursive: true, mode: 0o755 });
      writeFileSync(`${earlier}/hub/hub.db`, 'x', { mode: 0o644 });
      chmodSync(earlier, 0o755);
      chmodSync(`${earlier}/hub`, 0o755);
      const outside = `${d}/outside.txt`;
      writeFileSync(outside, 'x', { mode: 0o644 });
      symlinkSync(outside, `${earlier}/link`);
      await Effect.runPromise(backupsOver(quietHost()).run.runBackup(cfg, `${d}/cluster.toml`, new Date(2026, 0, 2)));
      const loose: string[] = [];
      const walk = (path: string): void => {
        const st = lstatSync(path);
        if (st.isSymbolicLink()) return;
        if (st.isDirectory()) {
          if ((st.mode & 0o777) !== 0o700) loose.push(path);
          for (const name of readdirSync(path)) walk(join(path, name));
        } else if ((st.mode & 0o777) !== 0o600) loose.push(path);
      };
      walk(`${d}/backups/2026-01-02`);
      expect(loose).toEqual([]);
      expect(statSync(earlier).mode & 0o777).toBe(0o700); // closed at the top: nothing in it is reachable
      expect(statSync(outside).mode & 0o777).toBe(0o644); // a link in a set is never followed
    } finally {
      done();
    }
  });

  test("a backup never copies a database an agent's link points to", async () => {
    const [d, done] = tempDir();
    try {
      const cfg = resolve(ONE, { cluster__data: d });
      const { copy, run } = backupsOver(utilWith());
      const agent = cfg.agents[0]?.path ?? '';
      mkdirSync(`${d}/outside/userdata`, { recursive: true });
      makeDatabase(`${d}/outside/userdata/other.sqlite`, 't', [7]); // a host's or another agent's
      makeDatabase(`${d}/outside/lone.sqlite`, 't', [8]);
      mkdirSync(`${agent}/home/.t3`, { recursive: true });
      symlinkSync(`${d}/outside/userdata`, `${agent}/home/.t3/userdata`); // a linked folder
      symlinkSync(`${d}/outside/lone.sqlite`, `${agent}/home/.t3/state.sqlite`); // a linked file
      expect(Effect.runSync(copy.databases(agent, backup.T3_DIR))).toEqual([]);
      expect(() => {
        Effect.runSync(copy.copyDb(agent, `${backup.T3_DIR}/state.sqlite`, `${d}/out/state.sqlite`));
      }).toThrow('not a plain file');
      expect(() => {
        Effect.runSync(copy.copyDb(agent, `${backup.T3_DIR}/userdata/other.sqlite`, `${d}/out/other.sqlite`));
      }).toThrow();
      expect(readdirSync(`${d}/out`)).toEqual([]);
      // the whole .t3 a link: nothing is backed up from it
      rmSync(`${agent}/home/.t3`, { recursive: true });
      symlinkSync(`${d}/outside`, `${agent}/home/.t3`);
      writeFileSync(`${d}/cluster.toml`, ONE);
      const out = await Effect.runPromise(run.runBackup(cfg, `${d}/cluster.toml`, new Date(2026, 0, 2)));
      expect(out.databases).toBe(0);
      expect(existsSync(`${d}/backups/2026-01-02/agents`)).toBe(false);
    } finally {
      done();
    }
  });

  test('a copy that hangs (a FIFO swapped in) is stopped and fails only that database', () => {
    const [d, done] = tempDir();
    const calls: { cmd: string[]; timeout?: number }[] = [];
    const fake = utilWith({
      run: (cmd, opts) => {
        calls.push({ cmd, ...(opts?.timeout === undefined ? {} : { timeout: opts.timeout }) });
        writeFileSync(`${d}/out/a.db.tmp`, 'half');
        return Effect.fail(new TimeoutExpired(`${cmd.join(' ')} timed out`));
      },
    });
    try {
      mkdirSync(`${d}/out`);
      const copy = BackupsCopyService.make(fake, {} as StacksDeploy, {} as StacksQueues);
      expect(() => {
        Effect.runSync(copy.copyDb(d, 'a.db', `${d}/out/a.db`, 1));
      }).toThrow(`its copy hung (stopped after ${1 + backup.HANG_S} s)`);
      expect(calls[0]?.timeout).toBe(1 + backup.HANG_S);
      expect(readdirSync(`${d}/out`)).toEqual([]);
    } finally {
      done();
    }
  });

  test('a live database in WAL mode is copied with what its WAL holds', () => {
    const [d, done] = tempDir();
    try {
      const { copy } = backupsOver(utilWith());
      makeDatabase(`${d}/a.db`, 't', [1]);
      const close = walWriter(`${d}/a.db`, 't', 2);
      try {
        expect(existsSync(`${d}/a.db-wal`)).toBe(true);
        Effect.runSync(copy.copyDb(d, 'a.db', `${d}/out/a.db`));
      } finally {
        close();
      }
      expect(columnValues(`${d}/out/a.db`, 't', 'x')).toEqual([1, 2]);
    } finally {
      done();
    }
  });

  test('a restore takes only a YYYY-MM-DD set, never a path out of the backups folder', async () => {
    const [d, done] = tempDir();
    try {
      const { run } = backupsOver(quietHost());
      const cfg = resolve(ONE.replace('data = "/srv/agentlab"', `data = "${d}"`));
      mkdirSync(backup.root(cfg), { recursive: true });
      mkdirSync(`${d}/outside/agents/sara/home/.t3`, { recursive: true });
      writeFileSync(`${d}/outside/agents/sara/state.sqlite`, 'planted');
      const climbing = relative(backup.root(cfg), `${d}/outside`);
      const refused = await Effect.runPromise(Effect.flip(run.restore(cfg, climbing, 'sara', true)));
      expect(refused.message).toContain('is no backup date');
      expect(existsSync(`${cfg.agents[0]?.path}/home/.t3/state.sqlite`)).toBe(false);
    } finally {
      done();
    }
  });

  test("a restore never writes through a link in the agent's folder", () => {
    const [d, done] = tempDir();
    try {
      const { copy } = backupsOver(quietHost());
      const agent = `${d}/agent`;
      mkdirSync(`${d}/outside`, { recursive: true });
      writeFileSync(`${d}/outside/statev2.sqlite`, 'host');
      writeFileSync(`${d}/outside/dump.rdb`, 'host');
      writeFileSync(`${d}/saved.sqlite`, 'restored');
      writeFileSync(`${d}/saved.rdb`, 'snapshot');
      mkdirSync(`${agent}/home/.t3`, { recursive: true });
      symlinkSync(`${d}/outside`, `${agent}/home/.t3/userdata`);
      expect(() => {
        Effect.runSync(copy.putBack(agent, 'userdata/statev2.sqlite', `${d}/saved.sqlite`));
      }).toThrow();
      // a link where the file goes is replaced, never written through
      symlinkSync(`${d}/outside/statev2.sqlite`, `${agent}/home/.t3/state.sqlite`);
      Effect.runSync(copy.putBack(agent, 'state.sqlite', `${d}/saved.sqlite`));
      expect(readFileSync(`${agent}/home/.t3/state.sqlite`, 'utf8')).toBe('restored');
      mkdirSync(`${agent}/home/.local/state/agent`, { recursive: true });
      symlinkSync(`${d}/outside`, `${agent}/home/${backup.AGENT_QUEUE_DIR}`);
      expect(() => {
        Effect.runSync(copy.putBackQueue(agent, `${d}/saved.rdb`, '2026-01-02'));
      }).toThrow();
      expect(readFileSync(`${d}/outside/statev2.sqlite`, 'utf8')).toBe('host');
      expect(readFileSync(`${d}/outside/dump.rdb`, 'utf8')).toBe('host');
      expect(readdirSync(`${d}/outside`).sort()).toEqual(['dump.rdb', 'statev2.sqlite']);
    } finally {
      done();
    }
  });

  test('adopt only signed-in agents', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = resolve(BASE);
      const signed = { ...cfg.agents[0], id: 'a', path: `${d}/a` } as (typeof cfg.agents)[number];
      const fresh = { ...cfg.agents[0], id: 'b', path: `${d}/b` } as (typeof cfg.agents)[number];
      mkdirSync(`${d}/a/home/.codex`, { recursive: true });
      mkdirSync(`${d}/b/home`, { recursive: true });
      writeFileSync(`${d}/a/home/.codex/auth.json`, '{}');
      writeFileSync(`${d}/b/home/.claude.json`, '{"numStartups": 1}');
      const fake = quietHost();
      const { files } = applyWith(fake);
      const adopt = (a: typeof signed) => Effect.runPromise(files.adopt(a, new Plan(false, fake)));
      expect(await adopt(signed)).toBe(true);
      expect(await adopt(signed)).toBe(false);
      expect(await adopt(fresh)).toBe(false);
      expect(existsSync(`${d}/a/home/.config/agent/onboarded`)).toBe(true);
      expect(existsSync(`${d}/b/home/.config`)).toBe(false);
      writeFileSync(`${d}/b/home/.claude.json`, '{"oauthAccount": {"emailAddress": "sara@example.com"}}');
      expect(await Effect.runPromise(files.signedIn(`${d}/b/home`))).toBe(true);
    } finally {
      done();
    }
  });
});
