// Backups encrypted to an age recipient ([backups] recipient): the config, a night's run, the sets kept (list, prune,
// cap), restore with and without the identity, and doctor. age is the fake of tests/agentctl/support/fake-age.ts.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { OUT, type UtilApi } from '#agentctl/src/core/util.ts';
import {
  backup,
  BackupsCopyService,
  BackupsRunService,
  BackupsSetsService,
} from '#agentctl/src/features/backups/index.ts';
import { newestDay } from '#agentctl/src/features/doctor/utils/storage.ts';
import type { StacksDeploy } from '#agentctl/src/features/stacks/index.ts';
import { parseArgs } from '#agentctl/src/main.ts';
import { Checks } from '#agentctl/src/features/stacks/utils/health.ts';
import { fakeAge, headerOf, identityFor, OTHER_RECIPIENT, RECIPIENT } from '#tests/agentctl/support/age.ts';
import { doctorWith } from '#tests/agentctl/support/doctor-with.ts';
import { ONE, problems, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';
import { stacksOver } from '#tests/agentctl/support/stacks.ts';
import { makeDatabase } from '#tests/agentctl/support/sqlite.ts';

let dir = '';
let done: () => void = () => undefined;
let identity = '';

beforeAll(() => {
  [dir, done] = tempDir();
  fakeAge(dir);
  identity = identityFor(dir);
});

afterAll(() => {
  done();
});

beforeEach(() => {
  quiet();
});

afterEach(() => {
  quiet();
});

// a host that runs what is not the machine's own (bash, tar, age, vacuum) for real, as root; the programs it runs and
// looks for see the PATH as the test left it (Bun keeps the one it started with otherwise)
const host = (overrides: Partial<UtilApi> = {}): UtilApi => {
  const base = utilWith();
  return {
    ...base,
    needRoot: () => Effect.void,
    run: (cmd, opts) => base.run(cmd, { env: { ...process.env }, ...opts }),
    which: (program) => Effect.sync(() => Bun.which(program, { PATH: process.env['PATH'] ?? '' })),
    ...overrides,
  };
};

function backupsOver(util: UtilApi, parts: { putBack?: string[][] } = {}) {
  const stacks = stacksOver(util);
  const real = BackupsCopyService.make(util, stacks.deploy, stacks.queues);
  const stops: string[] = [];
  const deploy = {
    stop: (_cfg: unknown, stack: string) => Effect.sync(() => stops.push(`stop ${stack}`)),
    start: (_cfg: unknown, stack: string) => Effect.sync(() => stops.push(`start ${stack}`)),
  } as unknown as StacksDeploy;
  // what is put back is read from the set as it is handed over (the real putBack chowns to the agent's user)
  const copy = {
    ...real,
    putBack: (_agentPath: string, rel: string, src: string) =>
      Effect.sync(() => {
        parts.putBack?.push([rel, readFileSync(src, 'utf8')]);
      }),
    putBackQueue: () => Effect.void,
  };
  const sets = BackupsSetsService.make(util);
  return { copy, sets, run: BackupsRunService.make(util, copy, sets, deploy), stops };
}

// a cluster in `d`: one agent with one database, the hub's state and the owner-only folders
function world(d: string, sections: Record<string, unknown> = {}) {
  const cfg = resolve(ONE, { cluster__data: d, ...sections });
  const t3 = `${cfg.agents[0]?.path ?? ''}/home/.t3/userdata`;
  mkdirSync(t3, { recursive: true });
  makeDatabase(`${t3}/statev2.sqlite`, 'chats', [1, 2, 3]);
  mkdirSync(`${d}/hub/data`, { recursive: true });
  writeFileSync(`${d}/hub/data/notify.json`, '{"device": "x"}');
  mkdirSync(`${d}/secrets/tokens`, { recursive: true });
  writeFileSync(`${d}/secrets/tokens/gate.key`, 'a-secret');
  writeFileSync(`${d}/cluster.toml`, ONE);
  return cfg;
}

const encrypted = { backups__recipient: RECIPIENT };
const NIGHT = new Date(2026, 0, 2);

// what `age -d | tar -t` lists of an encrypted set
function contents(file: string): string[] {
  const got = Bun.spawnSync(['bash', '-c', 'age -d -i "$0" "$1" | tar -t', identity, file], {
    env: { ...process.env },
    stderr: 'pipe',
  });
  if (!got.success) throw new Error(got.stderr.toString());
  return got.stdout.toString().split('\n').filter(Boolean);
}

describe('[backups] recipient in the config', () => {
  test('it is empty by default: nothing is encrypted', () => {
    expect(resolve(ONE).backups.recipient).toBe('');
    expect(problems(ONE, { backups__recipient: '' })).toBe('');
  });

  test('an age public key is accepted as it is', () => {
    expect(resolve(ONE, encrypted).backups.recipient).toBe(RECIPIENT);
  });

  test.each([
    ['a key that is too short', 'age1abc'],
    ['an identity (the private key)', `AGE-SECRET-KEY-1${'X'.repeat(58)}`],
    ['letters bech32 does not use', `age1${'b'.repeat(58)}`],
    ['a key with a trailing space', `${RECIPIENT} `],
    ['something that is not text', 7],
  ])('%s is refused, naming the key', (_name, value) => {
    expect(problems(ONE, { backups__recipient: value })).toContain('[backups] recipient must be an age public key');
  });
});

describe('a night with a recipient', () => {
  test('the set is one encrypted file; nothing plain is left beside it', async () => {
    const [d, gone] = tempDir();
    try {
      const cfg = world(d, encrypted);
      const out = await Effect.runPromise(backupsOver(host()).run.runBackup(cfg, `${d}/cluster.toml`, NIGHT));
      expect(out.databases).toBe(1);
      expect(readdirSync(`${d}/backups`)).toEqual(['2026-01-02.tar.age']); // no folder, no work folder, no .tmp
      const file = `${d}/backups/2026-01-02.tar.age`;
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(headerOf(readFileSync(file))).toBe(`fake-age-v1 ${RECIPIENT}`);
      const names = contents(file);
      expect(names).toContain('./hub/notify.json');
      expect(names).toContain('./secrets/tokens/gate.key');
      expect(names).toContain('./cluster.toml');
      expect(names.some((n) => n.endsWith('/statev2.sqlite'))).toBe(true);
      expect(OUT.messages.join('\n')).toContain('1 databases, 0 queues, encrypted');
    } finally {
      gone();
    }
  });

  test('the same night’s plain set is replaced by the encrypted one', async () => {
    const [d, gone] = tempDir();
    try {
      const cfg = world(d, encrypted);
      mkdirSync(`${d}/backups/2026-01-02/secrets`, { recursive: true });
      writeFileSync(`${d}/backups/2026-01-02/secrets/old.key`, 'plain');
      await Effect.runPromise(backupsOver(host()).run.runBackup(cfg, `${d}/cluster.toml`, NIGHT));
      expect(readdirSync(`${d}/backups`)).toEqual(['2026-01-02.tar.age']);
    } finally {
      gone();
    }
  });

  test('without age the run fails whole: no plain set is made in its place', async () => {
    const [d, gone] = tempDir();
    try {
      const cfg = world(d, encrypted);
      const run = backupsOver(host({ which: () => Effect.succeed(null) })).run;
      const error = await Effect.runPromise(Effect.flip(run.runBackup(cfg, `${d}/cluster.toml`, NIGHT)));
      expect(error.message).toContain('age is not installed');
      expect(readdirSync(`${d}/backups`)).toEqual([]); // the plaintext work folder is removed as well
    } finally {
      gone();
    }
  });

  test('an age that fails leaves no half file and no plaintext', async () => {
    const [d, gone] = tempDir();
    const path = process.env['PATH'];
    try {
      const cfg = world(d, encrypted);
      const bin = join(d, 'failing-bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'age'), '#!/bin/sh\ncat >/dev/null\necho "age: error: boom" >&2\nexit 1\n');
      chmodSync(join(bin, 'age'), 0o755);
      process.env['PATH'] = `${bin}:${path ?? ''}`;
      const error = await Effect.runPromise(
        Effect.flip(backupsOver(host()).run.runBackup(cfg, `${d}/cluster.toml`, NIGHT)),
      );
      expect(error.message).toContain('boom');
      expect(readdirSync(`${d}/backups`)).toEqual([]);
    } finally {
      process.env['PATH'] = path;
      gone();
    }
  });

  test('a run that was killed left plaintext: the next run removes it', async () => {
    const [d, gone] = tempDir();
    try {
      const cfg = world(d, encrypted);
      mkdirSync(`${d}/backups/.work/2026-01-01/secrets`, { recursive: true });
      writeFileSync(`${d}/backups/.work/2026-01-01/secrets/left.key`, 'plain');
      await Effect.runPromise(backupsOver(host()).run.runBackup(cfg, `${d}/cluster.toml`, NIGHT));
      expect(readdirSync(`${d}/backups`)).toEqual(['2026-01-02.tar.age']);
    } finally {
      gone();
    }
  });

  test('without a recipient the set is the folder it always was', async () => {
    const [d, gone] = tempDir();
    try {
      const cfg = world(d);
      await Effect.runPromise(backupsOver(host()).run.runBackup(cfg, `${d}/cluster.toml`, NIGHT));
      expect(readdirSync(`${d}/backups`)).toEqual(['2026-01-02']);
      expect(readFileSync(`${d}/backups/2026-01-02/secrets/tokens/gate.key`, 'utf8')).toBe('a-secret');
      expect(OUT.messages.join('\n')).toContain('backup 2026-01-02: 1 databases, 0 queues');
      expect(OUT.messages.join('\n')).not.toContain('encrypted');
    } finally {
      gone();
    }
  });
});

describe('the sets kept', () => {
  const makeSet = (d: string, name: string, bytes = 100 * 1024): void => {
    const path = `${d}/backups/${name}`;
    if (name.endsWith('.tar.age')) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.alloc(bytes, 1));
    } else {
      mkdirSync(`${path}/agents/sara`, { recursive: true });
      writeFileSync(`${path}/state.sqlite`, Buffer.alloc(bytes, 1));
    }
  };

  test('encrypted and plain sets are measured, capped oldest first, the newest always staying', () => {
    const [d, gone] = tempDir();
    try {
      const cfg = resolve(ONE, { cluster__data: d });
      const { sets } = backupsOver(host());
      for (const name of ['2026-01-01.tar.age', '2026-01-02', '2026-01-03.tar.age']) makeSet(d, name);
      writeFileSync(`${d}/backups/2026-01-04.tar.age.tmp`, 'half'); // not a set: never counted as one or removed
      const sizes = Effect.runSync(sets.setSizes(cfg));
      expect(sizes.map(([name]) => name)).toEqual(['2026-01-01.tar.age', '2026-01-02', '2026-01-03.tar.age']);
      const one = sizes[0]?.[1] ?? 0;
      expect(one).toBeGreaterThanOrEqual(100 * 1024);
      const fits = Effect.runSync(sets.capBackups(cfg, 2.5 * one));
      expect(fits.gone.map(([name]) => name)).toEqual(['2026-01-01.tar.age']);
      const tight = Effect.runSync(sets.capBackups(cfg, one / 2));
      expect(tight.gone.map(([name]) => name)).toEqual(['2026-01-02']);
      expect(readdirSync(`${d}/backups`).sort()).toEqual(['2026-01-03.tar.age', '2026-01-04.tar.age.tmp']);
      expect(backup.newestTooBig(tight)).toContain('the newest backup alone takes');
    } finally {
      gone();
    }
  });

  test('sets past keep_days go, whichever form they are in', () => {
    const [d, gone] = tempDir();
    try {
      const cfg = resolve(ONE, { cluster__data: d, backups__keep_days: 3 });
      const { sets } = backupsOver(host());
      for (const name of ['2026-01-01.tar.age', '2026-01-02', '2026-01-03.tar.age', '2026-01-04']) makeSet(d, name);
      mkdirSync(`${d}/backups/notes`);
      expect(Effect.runSync(sets.prune(cfg, new Date(2026, 0, 5)))).toEqual(['2026-01-01.tar.age', '2026-01-02']);
      expect(readdirSync(`${d}/backups`).sort()).toEqual(['2026-01-03.tar.age', '2026-01-04', 'notes']);
    } finally {
      gone();
    }
  });

  test('the list gives an encrypted set its date and size but not its agents, a plain one as before', () => {
    const [d, gone] = tempDir();
    try {
      const cfg = resolve(ONE, { cluster__data: d });
      const { sets } = backupsOver(host());
      makeSet(d, '2026-01-01.tar.age', 2 * 2 ** 20);
      makeSet(d, '2026-01-02');
      mkdirSync(`${d}/backups/.work`); // a run's own, never listed
      const rows = Effect.runSync(sets.listing(cfg));
      expect(rows).toEqual([
        { date: '2026-01-01', bytes: 2 * 2 ** 20, agents: [], encrypted: true },
        { date: '2026-01-02', bytes: 100 * 1024, agents: ['sara'], encrypted: false },
      ]);
      expect(backup.listLine(rows[0] as backup.Backup)).toBe('  2026-01-01       2.0 MiB  encrypted');
      expect(backup.listLine(rows[1] as backup.Backup)).toBe('  2026-01-02       0.1 MiB  sara');
    } finally {
      gone();
    }
  });

  test('every set but the one just made is closed, an encrypted file 0600 and a folder 0700', () => {
    const [d, gone] = tempDir();
    try {
      const cfg = resolve(ONE, { cluster__data: d });
      makeSet(d, '2026-01-01.tar.age');
      makeSet(d, '2026-01-02');
      chmodSync(`${d}/backups/2026-01-01.tar.age`, 0o644);
      chmodSync(`${d}/backups/2026-01-02`, 0o755);
      Effect.runSync(backupsOver(host()).sets.secure(cfg, '2026-01-01'));
      expect(statSync(`${d}/backups/2026-01-01.tar.age`).mode & 0o777).toBe(0o600);
      expect(statSync(`${d}/backups/2026-01-02`).mode & 0o777).toBe(0o700);
    } finally {
      gone();
    }
  });
});

describe('restore', () => {
  test('an encrypted set is opened with --identity and puts back only the agent’s databases', async () => {
    const [d, gone] = tempDir();
    try {
      const cfg = world(d, encrypted);
      const put: string[][] = [];
      const { run, stops } = backupsOver(host(), { putBack: put });
      await Effect.runPromise(run.runBackup(cfg, `${d}/cluster.toml`, NIGHT));
      const out = await Effect.runPromise(run.restore(cfg, '2026-01-02', 'sara', true, identity));
      expect(out.restored).toEqual(['userdata/statev2.sqlite']);
      expect(put.map(([rel]) => rel)).toEqual(['userdata/statev2.sqlite']);
      expect(put[0]?.[1]?.startsWith('SQLite format 3')).toBe(true);
      expect(stops).toEqual(['stop agentlab-agent-sara', 'start agentlab-agent-sara']);
      expect(readdirSync(`${d}/backups`)).toEqual(['2026-01-02.tar.age']); // the decrypted copy is removed
    } finally {
      gone();
    }
  });

  test('without --identity it refuses, saying what to do, and stops nothing', async () => {
    const [d, gone] = tempDir();
    try {
      const cfg = world(d, encrypted);
      const { run, stops } = backupsOver(host());
      await Effect.runPromise(run.runBackup(cfg, `${d}/cluster.toml`, NIGHT));
      const error = await Effect.runPromise(Effect.flip(run.restore(cfg, '2026-01-02', 'sara', true)));
      expect(error.message).toBe(
        'the 2026-01-02 backup is encrypted: restore it with --identity <your age identity file>',
      );
      expect(stops).toEqual([]);
    } finally {
      gone();
    }
  });

  test('an identity that is not a file, or does not open the set, fails and leaves no plaintext', async () => {
    const [d, gone] = tempDir();
    try {
      const cfg = world(d, encrypted);
      const { run, stops } = backupsOver(host());
      await Effect.runPromise(run.runBackup(cfg, `${d}/cluster.toml`, NIGHT));
      const missing = await Effect.runPromise(Effect.flip(run.restore(cfg, '2026-01-02', 'sara', true, `${d}/nope`)));
      expect(missing.message).toContain('is not a file');
      const wrong = await Effect.runPromise(
        Effect.flip(run.restore(cfg, '2026-01-02', 'sara', true, identityFor(dir, OTHER_RECIPIENT))),
      );
      expect(wrong.message).toContain('could not decrypt');
      expect(wrong.message).toContain('no identity matched');
      expect(stops).toEqual([]);
      expect(readdirSync(`${d}/backups`)).toEqual(['2026-01-02.tar.age']);
    } finally {
      gone();
    }
  });

  test('an agent the set does not hold is reported as for a plain set', async () => {
    const [d, gone] = tempDir();
    try {
      const cfg = world(d, encrypted);
      const { run } = backupsOver(host());
      await Effect.runPromise(run.runBackup(cfg, `${d}/cluster.toml`, NIGHT));
      const error = await Effect.runPromise(Effect.flip(run.restore(cfg, '2026-01-02', 'omar', true, identity)));
      expect(error.message).toContain('no backup of omar on 2026-01-02');
    } finally {
      gone();
    }
  });

  test('without --yes it lists what it would replace and asks, the set still opened only for the plan', async () => {
    const [d, gone] = tempDir();
    try {
      const cfg = world(d, encrypted);
      const { run, stops } = backupsOver(host());
      await Effect.runPromise(run.runBackup(cfg, `${d}/cluster.toml`, NIGHT));
      const error = await Effect.runPromise(Effect.flip(run.restore(cfg, '2026-01-02', 'sara', false, identity)));
      expect(error.message).toContain('re-run with --yes');
      expect(stops).toEqual([]);
      expect(readdirSync(`${d}/backups`)).toEqual(['2026-01-02.tar.age']);
    } finally {
      gone();
    }
  });

  test('a plain set restores as it always did, with or without an identity', async () => {
    const [d, gone] = tempDir();
    try {
      const cfg = world(d);
      const put: string[][] = [];
      const { run, stops } = backupsOver(host(), { putBack: put });
      await Effect.runPromise(run.runBackup(cfg, `${d}/cluster.toml`, NIGHT));
      const first = await Effect.runPromise(run.restore(cfg, '2026-01-02', 'sara', true));
      const second = await Effect.runPromise(run.restore(cfg, '2026-01-02', 'sara', true, `${d}/unused`));
      expect(first.restored).toEqual(['userdata/statev2.sqlite']);
      expect(second.restored).toEqual(['userdata/statev2.sqlite']);
      expect(put).toHaveLength(2);
      expect(stops).toHaveLength(4);
    } finally {
      gone();
    }
  });

  test('a date with no set at all is reported as before', async () => {
    const [d, gone] = tempDir();
    try {
      const cfg = world(d);
      const error = await Effect.runPromise(
        Effect.flip(backupsOver(host()).run.restore(cfg, '2025-12-25', 'sara', true, identity)),
      );
      expect(error.message).toBe('no backup of sara on 2025-12-25 (agentctl backup list)');
    } finally {
      gone();
    }
  });

  test('--identity is a value of the command', () => {
    expect(
      parseArgs(['backup', 'restore', '2026-01-02', 'sara', '--identity', '/keys/backup.txt']).value('identity'),
    ).toBe('/keys/backup.txt');
  });
});

describe('doctor', () => {
  test('an encrypted night counts as the newest backup', () => {
    expect(newestDay(['notes', '2026-01-01', '2026-01-03.tar.age', '2026-01-02.tar.age.tmp'])).toBe('2026-01-03');
  });

  test('with a recipient it warns when age is missing, and says nothing about age without one', async () => {
    const [d, gone] = tempDir();
    try {
      mkdirSync(`${d}/backups`, { recursive: true });
      writeFileSync(`${d}/backups/2026-12-05.tar.age`, 'x');
      const today = new Date('2026-12-05T12:00:00Z');
      const check = async (sections: Record<string, unknown>, age: boolean) => {
        const { storage } = doctorWith({
          util: { isRoot: Effect.succeed(false), which: () => Effect.succeed(age ? '/usr/bin/age' : null) },
        });
        const checks = new Checks();
        await Effect.runPromise(storage.backups(resolve(ONE, { cluster__data: d, ...sections }), checks, today));
        return checks.items;
      };
      const missing = await check(encrypted, false);
      expect(missing.map((i) => i.id)).toEqual(['backups', 'backups-age']);
      expect(missing[0]).toMatchObject({ ok: true }); // the encrypted file is the newest backup
      expect(missing[1]).toMatchObject({ ok: false, severity: 'warning' });
      expect(missing[1]?.message).toContain('age is not installed');
      expect((await check(encrypted, true))[1]).toMatchObject({ id: 'backups-age', ok: true });
      expect((await check({}, false)).map((i) => i.id)).toEqual(['backups']);
      expect(existsSync(`${d}/backups/2026-12-05.tar.age`)).toBe(true);
    } finally {
      gone();
    }
  });
});
