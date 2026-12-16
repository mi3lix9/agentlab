// Preloaded into every bun test run from the repo root (bunfig.toml): a run fails loudly, never the machine, and every
// test file starts from the same state whichever files ran before it in the same process (CI runs them in workers
// that keep one global across their files, in random order). A watch thread kills the run once its memory passes
// AGENTLAB_TEST_RSS_MB (default 1536; 0 is off). After each file: the environment is put back, spies and the clock are
// restored, what an app's own preload registered with onFileDone is reset (tests/agentctl/support/preload.ts empties
// agentctl's output), and a queue or worker left open fails that file, naming where it was made. The companion template
// ships this file, so it reaches nothing of one app. The rules are in AGENTS.md.
import { plugin } from 'bun';
import { afterAll, mock, setSystemTime } from 'bun:test';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { openQueues } from '@agentlab/platform/queue';

const fileResets: (() => void)[] = [];

// An app's preload puts back its own state after every test file.
export function onFileDone(reset: () => void): void {
  fileResets.push(reset);
}

const limitMb = Number(process.env['AGENTLAB_TEST_RSS_MB'] ?? 1536);
if (limitMb > 0) {
  new Worker(new URL('../../scripts/test-watch.ts', import.meta.url), { workerData: { limitMb } }).unref();
}

// a Valkey of its own per worker: AGENTLAB_TEST_QUEUE=/queue/{worker}.sock (CI starts one per worker)
const queue = process.env['AGENTLAB_TEST_QUEUE'];
if (queue?.includes('{worker}'))
  process.env['AGENTLAB_TEST_QUEUE'] = queue.replace('{worker}', process.env['BUN_TEST_WORKER_ID'] ?? '1');

// A test never touches the machine it runs on: these programs reach its services, containers and Windows side, and the
// real cluster.toml is the live cluster's. A test that needs one gives the code a fake Util (tests/agentctl/support).
const HOST_PROGRAMS = new Set(['systemctl', 'systemd-run', 'journalctl', 'docker', 'wsl', 'wsl.exe', 'powershell.exe']);
const WRAPPERS = new Set(['sudo', 'nice', 'timeout', 'env', 'setsid', 'nsenter', 'ionice', 'nohup']);

type Env = Record<string, string | undefined>;

// The host program a command would run, or undefined; a program in a temporary folder is a test's own fake.
const hostProgram = (cmd: readonly string[], options: { env?: Env } | undefined): string | undefined => {
  if (options?.env?.['PATH']?.startsWith(tmpdir())) return undefined;
  for (const word of cmd) {
    if (word.startsWith('-')) continue;
    const name = basename(word);
    if (HOST_PROGRAMS.has(name)) return isAbsolute(word) && word.startsWith(tmpdir()) ? undefined : name;
    if (!WRAPPERS.has(name)) return undefined;
  }
  return undefined;
};

const ranOnHost: string[] = [];
const bun = Bun as unknown as Record<'spawn' | 'spawnSync', (...args: unknown[]) => unknown>;
for (const name of ['spawn', 'spawnSync'] as const) {
  const real = bun[name].bind(Bun);
  bun[name] = (...args: unknown[]) => {
    const [first, second] = args as [unknown, { env?: Env } | undefined];
    const cmd = Array.isArray(first) ? (first as string[]) : (first as { cmd?: string[] } | undefined)?.cmd;
    const options = Array.isArray(first) ? second : (first as { env?: Env } | undefined);
    // an e2e test runs against built images and real Docker, by design (CI runs it only where Docker is meant)
    const program =
      cmd && !/\/tests\/[^/]+\/[^/]+\/e2e\//.test(new Error('who spawns').stack ?? '') && hostProgram(cmd, options);
    if (program) {
      const message =
        `test guard: a test ran \`${cmd.join(' ')}\` on the host (${program}). Give the code a fake Util ` +
        '(tests/agentctl/support/layers.ts) instead: a test once restarted live host units.';
      ranOnHost.push(message); // the code under test may swallow the throw; the file still fails when it ends
      throw new Error(message);
    }
    return real(...args);
  };
}

// the cluster.toml a command reads when none is given: a path no file is at, so a test that forgets one fails
process.env['AGENTLAB_CONFIG'] ??= join(tmpdir(), 'a-test-read-the-real-cluster.toml-give-it-a-config', 'cluster.toml');

const env = { ...process.env };
const cwd = process.cwd();

const where = (at: string) =>
  at
    .split('\n')
    .find((l) => /\.test\.ts|tests\/|testing\.ts/.test(l))
    ?.trim() ?? '';

function fileDone(file: string): void {
  for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
  Object.assign(process.env, env);
  if (process.cwd() !== cwd) process.chdir(cwd);
  mock.restore();
  setSystemTime();
  for (const reset of fileResets) reset();
  if (ranOnHost.length) throw new Error(ranOnHost.splice(0).join('\n'));
  const open = openQueues();
  if (!open.length) return;
  throw new Error(
    `test guard: ${file} left ${open.length} queue(s) or worker(s) open, still running after its tests:\n` +
      open.map((o) => `  ${o.kind} ${o.name} ${where(o.at)}`).join('\n'),
  );
}
(globalThis as Record<string, unknown>)['__agentlabTestFileDone'] = fileDone;
(globalThis as Record<string, unknown>)['__agentlabRanOnHost'] = ranOnHost; // the guard's own test empties it

// Each test file gets an afterAll of its own, the last it registers: a preload's own afterAll runs once per process.
plugin({
  name: 'agentlab-test-file-reset',
  setup(build) {
    build.onLoad({ filter: /\.test\.ts$/ }, async ({ path }) => ({
      loader: 'ts',
      contents:
        (await Bun.file(path).text()) +
        "\nimport { afterAll as __agentlabAfterAll } from 'bun:test';\n" +
        `__agentlabAfterAll(() => (globalThis as any).__agentlabTestFileDone(${JSON.stringify(path)}));\n`,
    }));
  },
});

// the last file's open queues fail it too when a file is loaded some other way
afterAll(() => {
  const open = openQueues();
  if (open.length) throw new Error(`test guard: ${open.length} queue(s) or worker(s) left open at the end of the run`);
});
