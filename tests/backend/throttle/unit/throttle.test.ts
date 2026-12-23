// Ported from host/tests/test_host.py: Throttle.
import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BROKER_FRESH_MS, SPOOL_DIR } from '@agentlab/platform/requests/spool';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { logger } from '@agentlab/platform/log';
import { REPO } from '#tests/support/repo.ts';
import { Effect, Layer } from 'effect';
import { HostContext } from '#backend/src/core/host-context.ts';
import { ThrottleBrokerService } from '#backend/src/features/throttle/broker.service.ts';
import { ThrottleFactsService } from '#backend/src/features/throttle/facts.service.ts';
import { ThrottlePeaksService } from '#backend/src/features/throttle/peaks.service.ts';
import { ThrottleSpoolService } from '#backend/src/features/throttle/spool.service.ts';
import { toAdmit, type MemoryUse, type ThrottleJob } from '#backend/src/features/throttle/utils/scheduler.ts';
import {
  ADMIT_GAP_MS,
  LIGHT_MB,
  ALIVE_EVERY_MS,
  DEFAULT_MB,
  IO_PRESSURE_DEFAULT,
  MAX_WAIT_MS,
  MEMORY_PRESSURE_MAX,
  PEAK_MARGIN,
} from '#backend/src/features/throttle/utils/settings.ts';
import * as handshake from '#backend/src/features/throttle/utils/spool.ts';
import { clusterIn, fakeHost } from '#tests/backend/support/host/helpers.ts';

const spools = ThrottleSpoolService.make();
const inSpool = <T>(home: string, work: (dir: handshake.SpoolDir) => T): T =>
  Effect.runSync(spools.inSpool(home, work));
const present = (cfg: Parameters<typeof spools.present>[0]) => Effect.runSync(spools.present(cfg));

// the broker's end of the handshake on an agent's spool, by the agent's home
const spool = {
  present,
  prepare: (home: string): void => {
    inSpool(home, (dir) => {
      handshake.prepare(dir);
    });
  },
  jobs: (agent: string, home: string) => inSpool(home, (dir) => handshake.jobs(dir, agent)),
  admit: (home: string, job: ThrottleJob): void => {
    inSpool(home, (dir) => {
      handshake.admit(dir, job);
    });
  },
  finished: (home: string) => inSpool(home, (dir) => handshake.finished(dir)),
  publishStatus: (home: string, jobs: readonly ThrottleJob[]): void => {
    inSpool(home, (dir) => {
      handshake.publishStatus(dir, jobs);
    });
  },
};

// one round of the broker over the agents in `c`, with `facts`' answers and the peaks in `peaksDir`
const tick = (c: ReturnType<typeof clusterIn>, peaksDir: string, facts: (typeof ThrottleFactsService)['Service']) =>
  Effect.runPromise(
    Effect.flatMap(Effect.service(ThrottleBrokerService), (b) => b.tick).pipe(
      Effect.provide(
        ThrottleBrokerService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HostContext, {
                ...fakeHost().host,
                cluster: () => c,
                log: logger('t', () => undefined),
              }),
              Layer.succeed(ThrottlePeaksService, ThrottlePeaksService.make(peaksDir)),
              Layer.succeed(ThrottleFactsService, facts),
              Layer.succeed(ThrottleSpoolService, spools),
            ),
          ),
        ),
      ),
    ),
  );

type Facts = (typeof ThrottleFactsService)['Service'];

const GB = 1024;
const POOL: MemoryUse = [2 * GB, 15 * GB];
const AGENTS = new Map<string, MemoryUse | undefined>([
  ['sara', [GB, 12 * GB]],
  ['omar', [GB, 12 * GB]],
]);

function job(
  agent: string,
  n: number,
  mb = 2 * GB,
  o: { admitted?: boolean; known?: boolean; signature?: string; rss?: number } = {},
): ThrottleJob {
  return {
    agent,
    id: `${agent}-${n}`,
    signature: o.signature ?? `npm build ${agent}-${n}`,
    tool: 'npm',
    label: `job ${n}`,
    created: n,
    seen: n,
    admitted: o.admitted ?? false,
    rssMb: o.rss ?? 0,
    estimateMb: mb,
    known: o.known ?? true,
  };
}

function admit(
  jobs: ThrottleJob[],
  o: { pool?: MemoryUse; memory?: number; io?: number; gap?: number } = {},
): string[] {
  return toAdmit(
    jobs,
    o.pool ?? POOL,
    AGENTS,
    o.memory ?? 0,
    o.io ?? 0,
    IO_PRESSURE_DEFAULT,
    o.gap ?? ADMIT_GAP_MS,
  ).map((j) => j.id);
}

describe('admission', () => {
  test('the oldest job starts when idle', () => {
    expect(admit([job('sara', 2), job('sara', 1)])).toEqual(['sara-1']);
  });

  test('one start at a time, and spaced', () => {
    const running = job('omar', 0, 2 * GB, { admitted: true });
    expect(admit([running, job('sara', 1)], { gap: ADMIT_GAP_MS - 1 })).toEqual([]);
    expect(admit([running, job('sara', 1)])).toEqual(['sara-1']);
  });

  test('a job known to be light does not wait for the gap, one never measured does', () => {
    const running = job('omar', 0, 2 * GB, { admitted: true });
    const soon = { gap: ADMIT_GAP_MS - 1 };
    expect(admit([running, job('sara', 1), job('sara', 2, LIGHT_MB)], soon)).toEqual(['sara-2']);
    expect(admit([running, job('sara', 1, LIGHT_MB, { known: false })], soon)).toEqual([]);
    expect(admit([running, job('sara', 1, LIGHT_MB)], { ...soon, memory: MEMORY_PRESSURE_MAX + 1 })).toEqual([]);
  });

  test('disk and memory pressure hold new jobs', () => {
    const running = job('omar', 0, 2 * GB, { admitted: true });
    expect(admit([running, job('sara', 1)], { io: IO_PRESSURE_DEFAULT + 1 })).toEqual([]);
    expect(admit([job('sara', 1)], { io: IO_PRESSURE_DEFAULT + 1 })).toEqual(['sara-1']);
    expect(admit([running, job('sara', 1)], { memory: MEMORY_PRESSURE_MAX + 1 })).toEqual([]);
    expect(admit([running, job('sara', 1)], { memory: MEMORY_PRESSURE_MAX - 1 })).toEqual(['sara-1']);
  });

  test('pool and agent room', () => {
    const running = job('omar', 0, 6 * GB, { admitted: true });
    expect(admit([running, job('sara', 1, 7 * GB)])).toEqual([]);
    expect(admit([running, job('sara', 1, 4 * GB)])).toEqual(['sara-1']);
    expect(admit([running, job('omar', 1, 6 * GB), job('sara', 2, 6 * GB)], { pool: [GB, 30 * GB] })).toEqual([
      'sara-2',
    ]);
  });

  test('fair between agents, and a new signature is measured once before another runs', () => {
    const running = [job('sara', 0, GB, { admitted: true }), job('sara', 1, GB, { admitted: true })];
    expect(admit([...running, job('sara', 2, GB), job('omar', 3, GB)])).toEqual(['omar-3']);
    const first = job('sara', 0, GB, { admitted: true, known: false, signature: 'npm build x' });
    expect(admit([first, job('omar', 1, GB, { known: false, signature: 'npm build x' })])).toEqual([]);
  });
});

test('peaks are learned and kept in the same file format', () => {
  const dir = mkdtempSync(join(tmpdir(), 'peaks-'));
  const peaks = ThrottlePeaksService.make(dir);
  expect(Effect.runSync(peaks.estimateMb('x', 'npm'))).toBe(DEFAULT_MB['npm'] ?? 0);
  Effect.runSync(peaks.record('x', 1000));
  Effect.runSync(peaks.record('x', 2000));
  expect(Effect.runSync(ThrottlePeaksService.make(dir).estimateMb('x', 'npm'))).toBe(Math.round(2000 * PEAK_MARGIN));
  expect(readFileSync(join(dir, 'peaks.json'), 'utf8')).toBe('{\n "x": [\n  1000,\n  2000\n ]\n}');
  expect(readdirSync(dir)).toEqual(['peaks.json']);
});

test('a Python-written peaks.json is read as it is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'peaks-'));
  writeFileSync(
    join(dir, 'peaks.json'),
    readFileSync(join(REPO, 'tests', 'backend', 'support', 'host', 'fixtures', 'python', 'peaks.json')),
  );
  const peaks = ThrottlePeaksService.make(dir);
  expect(Effect.runSync(peaks.known('npm install @ app'))).toBe(true);
  expect(Effect.runSync(peaks.estimateMb('npm install @ app', 'npm'))).toBe(Math.round(1800 * PEAK_MARGIN));
});

describe('the spool', () => {
  const data = mkdtempSync(join(tmpdir(), 'spool-'));
  const cfg = clusterIn(data);
  for (const a of cfg.agents) mkdirSync(join(a.path, 'home'), { recursive: true });

  test('round trip with the shim, homes from cluster.json', () => {
    const homes = spool.present(cfg);
    expect([...homes.keys()].sort()).toEqual(['omar', 'sara']);
    const home = homes.get('sara') ?? '';
    spool.prepare(home);
    const folder = join(home, SPOOL_DIR);
    expect(JSON.parse(readFileSync(join(folder, 'settings.json'), 'utf8'))).toEqual({ max_wait_s: 480 });
    writeFileSync(join(folder, 'j1.job'), JSON.stringify({ signature: 's', tool: 'npm', label: 'npm i', created: 1 }));
    const [found] = spool.jobs('sara', home);
    expect(found?.admitted).toBe(false);
    if (!found) throw new Error('no job');
    spool.admit(home, found);
    expect(spool.jobs('sara', home)[0]?.admitted).toBe(true);
    writeFileSync(join(folder, 'j1.done'), JSON.stringify({ signature: 's', peak_mb: 900 }));
    expect(spool.finished(home)).toEqual([['s', 900]]);
    expect(existsSync(join(folder, 'j1.done'))).toBe(false);
  });

  test('a tick rewrites nothing that has not changed, and refreshes broker.alive before the shim stops trusting it', () => {
    const home = join(cfg.agents[0]?.path ?? '', 'home');
    const folder = join(home, SPOOL_DIR);
    spool.prepare(home);
    spool.publishStatus(home, []);
    const inode = (name: string) => statSync(join(folder, name)).ino;
    const before = ['settings.json', 'broker.alive', 'status.json'].map(inode);
    spool.prepare(home);
    spool.publishStatus(home, []);
    expect(['settings.json', 'broker.alive', 'status.json'].map(inode)).toEqual(before);
    // broker.alive is read by the agents' shims: its `at` is epoch seconds
    const old = (Date.now() - ALIVE_EVERY_MS) / SECOND_MS - 1;
    writeFileSync(join(folder, 'broker.alive'), JSON.stringify({ at: old }));
    spool.prepare(home);
    const alive = JSON.parse(readFileSync(join(folder, 'broker.alive'), 'utf8')) as { at: number };
    expect(alive.at).toBeGreaterThan(old + ALIVE_EVERY_MS / SECOND_MS);
    expect(ALIVE_EVERY_MS * 2).toBeLessThan(BROKER_FRESH_MS);
  });

  test('a broker.alive from the future is rewritten with now', () => {
    const home = join(cfg.agents[0]?.path ?? '', 'home');
    const folder = join(home, SPOOL_DIR);
    spool.prepare(home);
    const ahead = Date.now() / 1000 + 3600;
    writeFileSync(join(folder, 'broker.alive'), JSON.stringify({ at: ahead }));
    spool.prepare(home);
    const alive = JSON.parse(readFileSync(join(folder, 'broker.alive'), 'utf8')) as { at: number };
    expect(alive.at).toBeLessThan(ahead);
    expect(alive.at).toBeGreaterThan((Date.now() - ALIVE_EVERY_MS) / SECOND_MS);
  });

  test('the next tick puts back a settings.json the agent changed', () => {
    const home = join(cfg.agents[0]?.path ?? '', 'home');
    const settings = join(home, SPOOL_DIR, 'settings.json');
    spool.prepare(home);
    const want = readFileSync(settings, 'utf8');
    writeFileSync(settings, JSON.stringify({ max_wait_s: 1 }));
    spool.prepare(home);
    expect(readFileSync(settings, 'utf8')).toBe(want);
    expect(JSON.parse(want)).toEqual({ max_wait_s: MAX_WAIT_MS / SECOND_MS });
  });

  test("never follows an agent's symlink", () => {
    const home = join(cfg.agents[1]?.path ?? '', 'home');
    const target = join(data, 'outside');
    mkdirSync(target, { recursive: true });
    mkdirSync(join(home, '.local', 'state'), { recursive: true });
    symlinkSync(target, join(home, SPOOL_DIR));
    expect(() => {
      spool.prepare(home);
    }).toThrow();
    expect(readdirSync(target)).toEqual([]);
  });

  test("the broker admits a waiting job, learns its peak, forgets a stale one and keeps the others' going", async () => {
    const d = mkdtempSync(join(tmpdir(), 'broker-'));
    const c = clusterIn(d);
    for (const a of c.agents) mkdirSync(join(a.path, 'home', SPOOL_DIR), { recursive: true });
    const sara = join(c.agents[0]?.path ?? '', 'home', SPOOL_DIR);
    const now = Date.now() / 1000;
    writeFileSync(
      join(sara, 'a.job'),
      JSON.stringify({ signature: 'npm i @ app', tool: 'npm', label: 'npm i · app', created: now }),
    );
    writeFileSync(join(sara, 'old.job'), JSON.stringify({ signature: 'x', tool: 'npm', label: 'x', created: 1 }));
    const stale = new Date(Date.now() - 120_000);
    utimesSync(join(sara, 'old.job'), stale, stale);
    writeFileSync(join(sara, 'z.done'), JSON.stringify({ signature: 'npm i @ app', peak_mb: 700 }));
    const facts: Facts = {
      pool: Effect.succeed([1000, 64_000]),
      agent: () => Effect.succeed([500, 12_000]),
      memoryPressure: Effect.succeed(0),
      ioPressure: Effect.succeed(0),
      refused: () => Effect.succeed(new Map()),
    };
    await tick(c, join(d, 'peaks'), facts);
    expect(JSON.parse(readFileSync(join(sara, 'a.go'), 'utf8'))).toEqual({
      estimate_mb: Math.round(700 * PEAK_MARGIN),
    });
    expect(existsSync(join(sara, 'old.job'))).toBe(false);
    expect(JSON.parse(readFileSync(join(sara, 'status.json'), 'utf8'))).toEqual({
      running: ['npm i · app'],
      waiting: [],
    });
    const alive = JSON.parse(readFileSync(join(sara, 'broker.alive'), 'utf8')) as { at: number };
    expect(alive.at).toBeGreaterThan(now - 5);
  });
});

test('two docker builds of one image run side by side, though docker never reports a peak', async () => {
  const d = mkdtempSync(join(tmpdir(), 'broker-'));
  try {
    const c = clusterIn(d);
    const sara = join(c.agents[0]?.path ?? '', 'home', SPOOL_DIR);
    for (const a of c.agents) mkdirSync(join(a.path, 'home', SPOOL_DIR), { recursive: true });
    const build = { signature: 'docker build @ shop', tool: 'docker', label: 'docker build', created: 1 };
    for (const name of ['a.job', 'b.job']) writeFileSync(join(sara, name), JSON.stringify(build));
    const facts: Facts = {
      pool: Effect.succeed([1000, 64_000]),
      agent: () => Effect.succeed([500, 12_000]),
      memoryPressure: Effect.succeed(0),
      ioPressure: Effect.succeed(0),
      refused: () => Effect.succeed(new Map()),
    };
    await tick(c, join(d, 'peaks'), facts);
    await tick(c, join(d, 'peaks'), facts);
    expect(['a.go', 'b.go'].map((name) => existsSync(join(sara, name)))).toEqual([true, true]);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('the disk budget', () => {
  test("a full disk refuses an agent's waiting jobs with why, and lets the others' run", async () => {
    const d = mkdtempSync(join(tmpdir(), 'broker-'));
    try {
      const c = clusterIn(d);
      const [sara, omar] = c.agents.map((a) => join(a.path, 'home', SPOOL_DIR));
      for (const dir of [sara, omar]) mkdirSync(dir ?? '', { recursive: true });
      const now = Date.now() / 1000;
      const job = (label: string): string => JSON.stringify({ signature: label, tool: 'npm', label, created: now });
      writeFileSync(join(sara ?? '', 'aaaaaaaaaaaa.job'), job('npm run build · shop'));
      writeFileSync(join(omar ?? '', 'bbbbbbbbbbbb.job'), job('npm test · site'));
      const facts: Facts = {
        pool: Effect.succeed([1000, 64_000]),
        agent: () => Effect.succeed([500, 12_000]),
        memoryPressure: Effect.succeed(0),
        ioPressure: Effect.succeed(0),
        refused: () =>
          Effect.succeed(new Map([['sara', 'This build or test run refused: the agents disk is 96% full.']])),
      };
      await tick(c, join(d, 'peaks'), facts);
      expect(JSON.parse(readFileSync(join(sara ?? '', 'aaaaaaaaaaaa.refused'), 'utf8'))).toEqual({
        reason: 'This build or test run refused: the agents disk is 96% full.',
      });
      expect(existsSync(join(sara ?? '', 'aaaaaaaaaaaa.go'))).toBe(false);
      expect(existsSync(join(omar ?? '', 'bbbbbbbbbbbb.go'))).toBe(true);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
