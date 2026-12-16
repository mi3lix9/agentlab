// What runs each host job. A job that runs agentctl follows its unit to the end; agentctl saying no is the job's answer
// (failed at once with agentctl's reason), a run that never started or was lost is tried again.
import { handle, idle, jobCancelled, type Handler } from '@agentlab/platform/queue';
import { UnrecoverableError, type Job } from 'bullmq';
import type { Host } from '@/core/host-context.ts';
import { unitActive } from '@/core/run.ts';
import type { RunApi } from '@/core/runner.ts';
import { MAIN } from '@/core/utils/host-settings.ts';
import { DeploysApplierService, command, summary } from '@/features/deploys/index.ts';
import { StacksInventoryService } from '@/features/stacks/index.ts';
import { budgetRefusal } from '@/features/storage/index.ts';
import {
  backupJob,
  convertJob,
  depsJob,
  janitorJob,
  janitorPreviewJob,
  joinJob,
  manageJob,
  requestJob,
  t3FrontendJob,
  updateJob,
} from './defs.ts';
import { requestJobRun } from './requests.ts';

export const RESULT = 'result: '; // the line a chore's process ends with: its result as JSON
export const STEP = 'step: '; // a line a chore's process prints as it moves on: what it is doing, for the job's progress
export const FAILED = 'failed: '; // the line a chore's process ends with when its work threw: why, in one line
const JANITOR_MS = 3 * 3600_000;
const RESTART_SETTLE_MS = 250; // how long a process lost without a word is given for its watcher's stop to be seen
const CONVERT_START_MS = 60_000; // agentctl itself waits 10 s for its unit to come up
// a whole run: capped installs, typechecks and test runs, bounded by its deadline (deps/machine.ts RUN_MAX_MS, 8 h)
const DEPS_MS = 9 * 3600_000;
// a whole build: T3's install and its production build of the web app
const T3_FRONTEND_MS = 2 * 3600_000;
// as the Python timers' units ran them: below the agents' work
const IDLE = ['Nice=10', 'IOSchedulingClass=idle'];
// a stuck backup would hold agentctl's lock and stall every other change, the nightly update included
const BACKUP_MAX = 'RuntimeMaxSec=3h';

export interface WorkerEnv {
  main?: string; // the host program a chore's process runs
  pollMs?: number; // how often a run's unit is looked at
  convertPollMs?: number;
  convertStartMs?: number; // how long a conversion may say `starting` without its unit
}

// agentctl in its unit: its summary when it worked, an unrecoverable failure with agentctl's own words when not.
async function agentctlJob(
  host: Host,
  run: RunApi,
  job: Job,
  argv: string[],
  pollMs: number | undefined,
  props: readonly string[] = [],
): Promise<string> {
  const ended = await run.promise(DeploysApplierService.make(host).run(job, argv, pollMs, props));
  const ok = ended.code === 0;
  const message = summary(ended.output, ok);
  if (!ok) throw new UnrecoverableError(message || `agentctl exited ${ended.code}`);
  return message;
}

// A chore's work in a process of its own at low priority, as the Python janitor's unit ran it: its walks, hashes and
// copies are synchronous and would otherwise stall the watcher's API, its request intake and its jobs' locks.
export async function inChild(
  host: Host,
  run: RunApi,
  env: WorkerEnv,
  argv: string[],
  timeoutMs: number,
  job?: Job,
): Promise<unknown> {
  const program = [process.execPath, env.main ?? MAIN, ...argv];
  // its steps, as the page's log shows them; a job delayed and run again (a wait for CI) adds to its log
  const deploys = DeploysApplierService.make(host);
  if (job?.id && !(await run.promise(deploys.hasLog(job.id)))) await run.promise(deploys.writeLog(job.id, ''));
  const onLine = (line: string): void => {
    if (!job?.id || !line.startsWith(STEP)) return;
    const step = line.slice(STEP.length).trim();
    job.updateProgress({ step }).catch(() => undefined); // only a hint for the page
    run.sync(deploys.appendLog(job.id, `${new Date().toLocaleTimeString('en-GB')} ${step}\n`));
  };
  const { code, out } = await host.run(['nice', '-n', '10', 'ionice', '-c', '3', ...program], {
    timeoutMs,
    onLine,
    signal: jobCancelled(), // a person cancelled the job: its process stops
  });
  const lines = out.split('\n').filter((l) => l.trim());
  const result = lines.findLast((l) => l.startsWith(RESULT));
  if (code !== 0 || result === undefined) {
    // a restart signals the process and its watcher together: when the watcher is stopping, the job goes back in line
    // to run again (a try is not used) instead of failing with whatever the dying process last printed
    if (!lines.some((l) => l.startsWith(FAILED))) await idle(RESTART_SETTLE_MS);
    throw new Error(failure(lines)?.slice(-300) || lost(argv, code, lines));
  }
  return JSON.parse(result.slice(RESULT.length)) as unknown;
}

// A process that ended with no result and nothing to say why (killed, or stopped with its watcher): what it was doing.
function lost(argv: readonly string[], code: number, lines: readonly string[]): string {
  const step = lines
    .findLast((l) => l.startsWith(STEP))
    ?.slice(STEP.length)
    .trim();
  return `${argv.join(' ')} ended with code ${code} and no result${step ? ` while: ${step}` : ''}`;
}

// Bun's report of a crash around its error line: the source excerpt, the caret, the stack and its own version banner
const CRASH_NOISE = [/^\s*at /, /^\s*\d+ \| /, /^\s*\^\s*$/, /^Bun v\d/];

// Why a chore's process failed: its own `failed:` line, else the error line of a crash, else its last line that says
// something (never Bun's banner, a stack frame or a step: a step is where it was, not why it ended).
export function failure(lines: readonly string[]): string | undefined {
  const own = lines.findLast((l) => l.startsWith(FAILED));
  if (own) return own.slice(FAILED.length).trim();
  const said = lines.filter((l) => !l.startsWith(STEP) && !CRASH_NOISE.some((noise) => noise.test(l)));
  return (said.findLast((l) => /^(\w*Error|error)\b.*:/.test(l)) ?? said.at(-1))?.trim();
}

// A heavy job (one that writes gigabytes) starts only while the disk budget is under its block level: else it fails
// with why, and runs again on its next schedule or a person's retry.
function unlessBudgetFull(host: Host, what: string): void {
  const why = budgetRefusal(host.store, what);
  if (why) throw new UnrecoverableError(why);
}

// A conversion's state, from agentctl's file: done, still going, or stopped with why.
function conversion(
  host: Host,
  run: RunApi,
  disk: string,
): { state: string; why: string; progress: Record<string, unknown> } {
  const got = run.sync(DeploysApplierService.make(host).conversionState(disk));
  if (!got) return { state: '', why: '', progress: {} };
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  return { state: text(got['state']), why: text(got['why']), progress: got };
}

export function handlers(host: Host, env: WorkerEnv, run: RunApi): Handler[] {
  return [
    handle(manageJob, async (data, job) => {
      const [argv, title] = command(data.job);
      try {
        const message = await agentctlJob(host, run, job, argv, env.pollMs);
        host.events.record('agents', `${title} done`, message.slice(0, 300), true);
        return { ok: true, message };
      } catch (error) {
        if (error instanceof UnrecoverableError || job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
          host.events.record('agents', `${title} failed`, (error as Error).message.slice(0, 300), false);
        }
        throw error;
      }
    }),
    // the hub's Retry of a conversion: agentctl starts its unit again, then this follows the state file to its end
    handle(convertJob, async (data, job) => {
      const before = conversion(host, run, data.disk);
      if (before.state !== 'copying' && before.state !== 'waiting' && before.state !== 'switching') {
        unlessBudgetFull(host, `Converting the ${data.disk} disk`);
        await agentctlJob(host, run, job, ['storage', 'convert', data.disk, '--start'], env.pollMs);
      }
      const followed = Date.now();
      for (;;) {
        const now = conversion(host, run, data.disk);
        await job.updateProgress({ ...now.progress });
        if (now.state === 'done') return { ok: true, message: `the ${data.disk} disk is btrfs now` };
        if (now.state === 'blocked') throw new UnrecoverableError(now.why || 'a tool the conversion needs is missing');
        if (now.state === 'paused' || !now.state) throw new Error(now.why || 'the conversion stopped');
        // still under way, as long as its unit runs (a unit gone mid-copy leaves the state where it was); a unit that
        // never came up leaves it at starting, which never holds the host queue for good
        const settling = now.state === 'starting' && Date.now() - followed < (env.convertStartMs ?? CONVERT_START_MS);
        if (!settling && !(await unitActive(host.run, `agentlab-convert-${data.disk}`))) {
          throw new Error(`the conversion's unit stopped while ${now.state}`);
        }
        await idle(env.convertPollMs ?? 15_000);
      }
    }),
    handle(updateJob, async (_data, job) => ({
      ok: true,
      message: await agentctlJob(host, run, job, ['update', '--scheduled'], env.pollMs, IDLE),
    })),
    handle(backupJob, async (_data, job) => {
      unlessBudgetFull(host, 'The backup');
      return {
        ok: true,
        message: await agentctlJob(host, run, job, ['backup', 'run'], env.pollMs, [...IDLE, BACKUP_MAX]),
      };
    }),
    handle(requestJob, async (data, job) => {
      const [ok, message] = await requestJobRun(host, run, job, data.agent, data.request, data.legacy);
      return { ok, message };
    }),
    handle(janitorJob, async (data, job) => inChild(host, run, env, ['janitor', '--why', data.why], JANITOR_MS, job)),
    handle(janitorPreviewJob, async (_data, job) =>
      inChild(host, run, env, ['janitor', '--dry', '--why', 'preview'], JANITOR_MS, job),
    ),
    // a job started while another one's run is in flight (a deploy, the schedule, the hub) joins that run and ends
    handle(depsJob, async (_data, job) => {
      unlessBudgetFull(host, 'The dependency upgrade');
      const result = await inChild(host, run, env, ['deps-upgrade'], DEPS_MS, job);
      const got = result as { joined?: unknown } | null;
      if (typeof got?.joined === 'string') {
        return { ok: true, message: `Joined the dependency run in flight (${got.joined})` };
      }
      return result;
    }),
    // the build's own process records its outcome (the key it was for, why it failed) where the hub's card reads it
    handle(t3FrontendJob, async (_data, job) => {
      unlessBudgetFull(host, 'The T3 frontend build');
      return inChild(host, run, env, ['t3-frontend-build'], T3_FRONTEND_MS, job);
    }),
    handle(joinJob, async (data) => {
      await run.promise(StacksInventoryService.make().applyFix(host, data));
      return { ok: true };
    }),
  ];
}
