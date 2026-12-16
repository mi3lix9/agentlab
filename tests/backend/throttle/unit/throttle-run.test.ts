import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { ThrottleProcService } from '#backend/src/features/throttle/proc.service.ts';
import { ThrottleRunService } from '#backend/src/features/throttle/run.service.ts';
import { ThrottleSpoolService } from '#backend/src/features/throttle/spool.service.ts';
import { refusedWhy } from '#backend/src/features/throttle/utils/spool.ts';
import { describe, type Options } from '#backend/src/features/throttle/utils/throttle-run.ts';

const procs = ThrottleProcService.make();
const plainDir = ThrottleSpoolService.make().plainDir;
const project = (cwd: string) => Effect.runSync(procs.project(cwd));
const ownRoomMb = (cgroup: string) => Effect.runSync(procs.ownRoomMb(cgroup));
const treeRssMb = (root: number, proc: string) => Effect.runSync(procs.treeRssMb(root, proc));
const running = <A>(o: Options, use: (run: ThrottleRunService['Service']) => Effect.Effect<A, unknown>) =>
  Effect.runPromise(
    Effect.flatMap(Effect.service(ThrottleRunService), use).pipe(Effect.provide(ThrottleRunService.layer(o))),
  );
const admit = (o: Options, tool: string, signature: string, label: string, deadline: number) =>
  running(o, (r) => r.admit(tool, signature, label, deadline));
const report = (o: Options, id: string, tool: string, signature: string, peak: number) =>
  running(o, (r) => r.report(id, tool, signature, peak));
const runMeasured = (o: Options, argv: readonly string[], id: string | undefined) =>
  running(o, (r) => r.runMeasured(argv, id));
const main = (argv: readonly string[], o: Options) => running(o, (r) => r.run(argv));

let dir = '';
let spool = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'throttle-'));
  spool = join(dir, 'spool');
  mkdirSync(spool);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function options(over: Partial<Options> = {}): Options {
  return {
    spool,
    cwd: dir,
    cgroup: join(dir, 'no-cgroup'), // unknown: as good as unlimited
    proc: '/proc',
    now: () => Date.now(),
    sleep: (ms) => Effect.sleep(Math.min(ms, 20)),
    ...over,
  };
}

const alive = (): void => {
  writeFileSync(join(spool, 'broker.alive'), JSON.stringify({ at: Date.now() / SECOND_MS })); // the shims' file: seconds
};

test('a command is described by its tool, first two words and the repository it runs in', () => {
  mkdirSync(join(dir, 'shop', '.git'), { recursive: true });
  mkdirSync(join(dir, 'shop', 'web', 'src'), { recursive: true });
  expect(project(join(dir, 'shop', 'web', 'src'))).toBe('shop');
  expect(describe('bun', ['run', '--watch', 'build', 'extra'], project(join(dir, 'shop', 'web')))).toEqual([
    'bun run build @ shop',
    'bun run build · shop',
  ]);
  expect(project('/')).toBe('');
});

test("this agent's room is its cgroup limit less what it uses, the file cache counting as free", () => {
  const cg = join(dir, 'cg');
  mkdirSync(cg);
  writeFileSync(join(cg, 'memory.max'), `${8 * 1024 ** 3}\n`);
  writeFileSync(join(cg, 'memory.current'), `${6 * 1024 ** 3}\n`);
  writeFileSync(join(cg, 'memory.stat'), `anon 100\nfile ${1024 ** 3}\n`);
  expect(ownRoomMb(cg)).toBe(3072);
  writeFileSync(join(cg, 'memory.max'), 'max\n');
  expect(ownRoomMb(cg)).toBe(1e6);
  expect(ownRoomMb(join(dir, 'missing'))).toBe(1e6);
});

test("a process tree's memory adds up its children at any depth", () => {
  const proc = join(dir, 'proc');
  const fake = (pid: number, parent: number, pages: number): void => {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    const rest = ['S', parent, ...Array.from({ length: 19 }, () => 0), pages];
    writeFileSync(join(proc, String(pid), 'stat'), `${pid} (sh (x)) ${rest.join(' ')}\n`);
  };
  fake(10, 1, 256 * 2); // 2 MB
  fake(11, 10, 256 * 3);
  fake(12, 11, 256);
  fake(13, 1, 256 * 100); // someone else's
  expect(treeRssMb(10, proc)).toBe(6);
});

test('without a live broker it runs on the local check, writing nothing to the spool', async () => {
  expect(await admit(options(), 'bun', 'sig', 'label', Date.now() + 5 * SECOND_MS)).toBeUndefined();
  expect(readdirSync(spool)).toEqual([]);
});

test('with a live broker it waits for its go, touching its job meanwhile', async () => {
  alive();
  const waiting = admit(options(), 'bun', 'bun test @ shop', 'bun test · shop', Date.now() + 10 * SECOND_MS);
  let job: string | undefined;
  for (let i = 0; i < 100 && !job; i++) {
    job = readdirSync(spool).find((f) => f.endsWith('.job'));
    await Bun.sleep(10);
  }
  expect(job).toMatch(/^[0-9a-f]{12}\.job$/);
  const id = (job ?? '').slice(0, 12);
  expect(JSON.parse(readFileSync(join(spool, `${id}.job`), 'utf8'))).toMatchObject({
    signature: 'bun test @ shop',
    tool: 'bun',
    label: 'bun test · shop',
  });
  writeFileSync(join(spool, `${id}.go`), JSON.stringify({ estimate_mb: 900 }));
  expect(await waiting).toBe(id);
});

test('a broker that goes quiet leaves the decision to the local check; the deadline ends any wait', async () => {
  alive();
  let t = Date.now();
  const o = options({ now: () => t });
  const waiting = admit(o, 'bun', 's', 'l', t + 60 * SECOND_MS);
  await Bun.sleep(30);
  t += 30 * SECOND_MS; // broker.alive is stale now
  expect(await waiting).toMatch(/^[0-9a-f]{12}$/);
});

test("a job the broker refuses stops waiting, says the broker's reason and leaves nothing behind", async () => {
  alive();
  const waiting = admit(options(), 'bun', 'bun run build @ shop', 'bun run build · shop', Date.now() + 10 * SECOND_MS);
  let job: string | undefined;
  for (let i = 0; i < 100 && !job; i++) {
    job = readdirSync(spool).find((f) => f.endsWith('.job'));
    await Bun.sleep(10);
  }
  const id = (job ?? '').slice(0, 12);
  writeFileSync(join(spool, `${id}.refused`), JSON.stringify({ reason: 'This build refused: the disk is full.' }));
  expect(await waiting).toBe(id);
  expect(refusedWhy(plainDir(spool), id)).toBe('This build refused: the disk is full.');
  expect(readdirSync(spool).filter((f) => f.startsWith(id))).toEqual([]);
  expect(refusedWhy(plainDir(spool), 'abc123abc123')).toBeUndefined();
});

test('the report says the peak (none for docker) and clears the job', async () => {
  for (const f of ['abc123abc123.job', 'abc123abc123.go', 'abc123abc123.run']) writeFileSync(join(spool, f), '{}');
  await report(options(), 'abc123abc123', 'bun', 'bun test @ shop', 812);
  expect(readdirSync(spool)).toEqual(['abc123abc123.done']);
  expect(JSON.parse(readFileSync(join(spool, 'abc123abc123.done'), 'utf8'))).toEqual({
    signature: 'bun test @ shop',
    peak_mb: 812,
  });
  await report(options(), 'def456def456', 'docker', 'docker build @ shop', 812);
  expect(JSON.parse(readFileSync(join(spool, 'def456def456.done'), 'utf8'))).toEqual({
    signature: 'docker build @ shop',
    peak_mb: null,
  });
});

test('the command runs at nice 19 and its exit code or signal is what the run ends with', async () => {
  expect((await runMeasured(options(), ['sh', '-c', 'exit 3'], undefined))[0]).toBe(3);
  expect((await runMeasured(options(), ['sh', '-c', 'kill -TERM $$'], undefined))[0]).toBe('SIGTERM');
  const [code] = await runMeasured(options(), ['sh', '-c', 'test "$(nice)" -ge 19'], 'aaaaaaaaaaaa');
  expect(code).toBe(0);
  expect(JSON.parse(readFileSync(join(spool, 'aaaaaaaaaaaa.run'), 'utf8'))).toHaveProperty('rss_mb');
});

test('a whole run with a broker: job, go, the leader mark while it runs, then the done report', async () => {
  alive();
  const broker = setInterval(() => {
    for (const f of readdirSync(spool).filter((f) => f.endsWith('.job'))) {
      const go = join(spool, f.replace('.job', '.go'));
      if (!existsSync(go)) writeFileSync(go, JSON.stringify({ estimate_mb: 100 }));
    }
  }, 10);
  try {
    const marker = join(dir, 'saw-leader');
    const script = `ls ${spool} | grep -q '^pid-' && touch ${marker}; exit 0`;
    expect(await main(['make', 'sh', '-c', script], options())).toBe(0);
    expect(existsSync(marker)).toBe(true);
    const files = readdirSync(spool);
    expect(files.filter((f) => f.endsWith('.done'))).toHaveLength(1);
    expect(files.filter((f) => /\.(job|go|run)$/.test(f) || f.startsWith('pid-'))).toEqual([]);
  } finally {
    clearInterval(broker);
  }
});
