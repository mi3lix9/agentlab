import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { ThrottleRunService } from '#backend/src/features/throttle/run.service.ts';
import { ThrottleSpoolService } from '#backend/src/features/throttle/spool.service.ts';
import {
  HISTORY_FILE,
  HISTORY_KEEP,
  HISTORY_MAX_BYTES,
  shortCommand,
  type JobRecord,
} from '#backend/src/features/throttle/utils/history.ts';
import { toAdmit, type ThrottleJob } from '#backend/src/features/throttle/utils/scheduler.ts';
import { ADMIT_GAP_MS } from '#backend/src/features/throttle/utils/settings.ts';
import type { Options } from '#backend/src/features/throttle/utils/throttle-run.ts';

let dir = '';
let spool = '';
let clock = 0;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'throttle-history-'));
  spool = join(dir, 'spool');
  mkdirSync(spool);
  clock = Date.now();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// a clock that only sleeping moves; `onSleep` plays the broker
const options = (onSleep: () => void = () => undefined): Options => ({
  spool,
  cwd: dir,
  cgroup: join(dir, 'no-cgroup'),
  proc: '/proc',
  now: () => clock,
  sleep: (ms) =>
    Effect.sync(() => {
      clock += ms;
      onSleep();
    }),
});

const alive = (): void => {
  writeFileSync(join(spool, 'broker.alive'), JSON.stringify({ at: clock / SECOND_MS }));
};

const run = (o: Options, argv: readonly string[]) =>
  Effect.runPromise(
    Effect.flatMap(Effect.service(ThrottleRunService), (t) => t.run(argv)).pipe(
      Effect.provide(ThrottleRunService.layer(o)),
    ),
  );

const lines = (): JobRecord[] =>
  readFileSync(join(spool, HISTORY_FILE), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as JobRecord);

const said = async (work: () => Promise<unknown>): Promise<string> => {
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await work();
    return stderr.mock.calls.map((c) => String(c[0])).join('');
  } finally {
    stderr.mockRestore();
  }
};

// a broker that holds the job for `reason` until `goAt`
const broker = (reason: (waitedMs: number) => string, goAt: number) => {
  const asked = clock;
  return () => {
    alive();
    const id = [...new Bun.Glob('*.job').scanSync(spool)][0]?.slice(0, 12) ?? '';
    writeFileSync(join(spool, `${id}.held`), JSON.stringify({ reason: reason(clock - asked) }));
    if (clock - asked >= goAt) writeFileSync(join(spool, `${id}.go`), JSON.stringify({ estimate_mb: 100 }));
  };
};

test('a job that did not wait is recorded and says nothing', async () => {
  alive();
  const o = options(broker(() => 'its turn', 0));
  expect(await said(() => run(o, ['make', 'true', 'check']))).toBe('');
  expect(lines()).toEqual([
    {
      asked: new Date(lines()[0]?.asked ?? '').toISOString(),
      tool: 'make',
      command: 'make check',
      waited_ms: 500,
      ran_ms: 0,
      held_by: 'its turn',
      forced: false,
    },
  ]);
});

test('a job held then admitted says how long and for what held it longest', async () => {
  alive();
  const o = options(broker((ms) => (ms < 30 * SECOND_MS ? 'pool memory' : 'the gap between starts'), 42 * SECOND_MS));
  expect(await said(() => run(o, ['make', 'sh', '-c', 'exit 3']))).toBe('throttle: waited 42 s for pool memory\n');
  expect(lines()[0]).toMatchObject({ waited_ms: 42 * SECOND_MS, held_by: 'pool memory', forced: false });
});

test('a job that ran because the max wait passed is marked forced', async () => {
  alive();
  writeFileSync(join(spool, 'settings.json'), JSON.stringify({ max_wait_s: 20 }));
  const o = options(broker(() => 'memory pressure', Infinity));
  expect(await said(() => run(o, ['make', 'true']))).toBe('throttle: waited 20 s for memory pressure\n');
  expect(lines()[0]).toMatchObject({ held_by: 'memory pressure', forced: true });
});

test('a recorder that fails leaves the command and its exit code alone', async () => {
  mkdirSync(join(spool, HISTORY_FILE)); // appending to a folder throws
  expect(await run(options(), ['make', 'sh', '-c', 'exit 3'])).toBe(3);
});

test('the history is trimmed to the newest lines once it is too big', () => {
  const old = `${JSON.stringify({ command: 'x'.repeat(200) })}\n`;
  writeFileSync(join(spool, HISTORY_FILE), old.repeat(Math.ceil(HISTORY_MAX_BYTES / old.length)));
  const entry: JobRecord = {
    asked: new Date(0).toISOString(),
    tool: 'bun',
    command: 'bun test',
    waited_ms: 0,
    ran_ms: 1,
    held_by: null,
    forced: false,
  };
  Effect.runSync(ThrottleSpoolService.make().record(spool, entry));
  expect(lines()).toHaveLength(HISTORY_KEEP);
  expect(lines().at(-1)).toEqual(entry);
});

test('a short command stops at the first flag, path or value', () => {
  expect(shortCommand('bun', ['run', 'build:web', 'extra'])).toBe('bun run build:web');
  expect(shortCommand('docker', ['build', '--build-arg', 'TOKEN=abc', '.'])).toBe('docker build');
  expect(shortCommand('make', ['TOKEN=abc', 'all'])).toBe('make');
  expect(shortCommand('npm', ['--token', 'abc', 'install'])).toBe('npm');
});

test('the scheduler says what holds each job it leaves waiting', () => {
  const job = (agent: string, n: number, mb: number, admitted = false): ThrottleJob => ({
    agent,
    id: `${agent}-${n}`,
    signature: `${agent}-${n}`,
    tool: 'npm',
    label: 'job',
    created: n,
    seen: n,
    admitted,
    rssMb: 0,
    estimateMb: mb,
    known: true,
  });
  const agents = new Map([
    ['sara', [0, 4096] as [number, number]],
    ['omar', [0, 64_000] as [number, number]],
  ]);
  const held = (jobs: ThrottleJob[], pool: number, io = 0, gap = ADMIT_GAP_MS) => {
    toAdmit(jobs, [0, pool], agents, 0, io, 25, gap);
    return jobs.filter((j) => !j.admitted).map((j) => j.heldBy);
  };
  const running = () => job('omar', 0, 100, true);
  expect(held([running(), job('sara', 1, 100)], 64_000, 50)).toEqual(['disk pressure']);
  expect(held([running(), job('sara', 1, 2000)], 64_000, 0, 0)).toEqual(['the gap between starts']);
  expect(held([running(), job('sara', 1, 9000), job('sara', 2, 100)], 64_000)).toEqual([
    'agent memory',
    'agent memory',
  ]);
  expect(held([running(), job('sara', 1, 9000), job('omar', 2, 100)], 4000)).toContain('pool memory');
});
