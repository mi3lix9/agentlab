// The host's side: a Manage job is one agentctl command (utils/manage.ts) that runs in a transient systemd unit with a
// memory cap (utils/units.ts), so a watcher restart or an update of the host app never cuts it off; its output is the
// job's log, which the hub reads through here. A job that runs agentctl follows its unit to the end.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Manage } from '@agentlab/core/host';
import { CancelledError, idle, ReleasedError } from '@agentlab/platform/queue';
import type { Job } from 'bullmq';
import { Context, Effect, Layer } from 'effect';
import { HostContext, type Host } from '@/core/host-context.ts';
import { unitActive } from '@/core/run.ts';
import { now } from '@/core/utils/clock.ts';
import { UnitLost, UnitNotStarted } from './errors.ts';
import { command } from './utils/manage.ts';
import { exitCodeOf, logPath, LOST_AFTER_MS, unitCommand, unitName, UnitRun, type Ended } from './utils/units.ts';

// Why a run ended with no exit code: its unit never started or went away, or the job was let go (a ReleasedError, a
// restart) or cancelled (a CancelledError).
type RunFailed = UnitNotStarted | UnitLost | Error;

export interface DeploysApplier {
  // [agentctl arguments, title] for a job
  readonly command: (job: Manage) => [argv: string[], title: string];
  // One run of agentctl for a job: started, or re-attached to after the job's worker died, then followed to its end.
  // The job's data holds the run while it lasts, under `run`.
  readonly run: (
    job: Job,
    argv: readonly string[],
    pollMs?: number,
    props?: readonly string[],
  ) => Effect.Effect<Ended, RunFailed>;
  // the last `bytes` of a job's log
  readonly log: (jobId: string, bytes: number) => Effect.Effect<string>;
  readonly writeLog: (jobId: string, text: string) => Effect.Effect<void>;
  readonly hasLog: (jobId: string) => Effect.Effect<boolean>;
  readonly appendLog: (jobId: string, text: string) => Effect.Effect<void>;
  // the state file agentctl keeps of a disk's conversion (undefined: none, or not readable)
  readonly conversionState: (disk: string) => Effect.Effect<Record<string, unknown> | undefined>;
}

export class DeploysApplierService extends Context.Service<DeploysApplierService, DeploysApplier>()(
  'agentlab/deploys/DeploysApplierService',
) {
  static make(host: Host): DeploysApplier {
    const output = (run: UnitRun): string => {
      try {
        return readFileSync(run.log).subarray(run.from).toString('utf8');
      } catch {
        return '';
      }
    };

    // Starts `agentctl <argv>` in its unit (with `props`, systemd properties); fails when systemd-run refused (the job
    // tries again later).
    const start = (job: Job, argv: readonly string[], props: readonly string[]) =>
      Effect.gen(function* starting() {
        const id = job.id ?? '';
        const dir = join(host.paths.watch, 'jobs');
        const log = logPath(host, id);
        const rc = join(dir, `${id}.rc`);
        const from = yield* Effect.sync(() => {
          mkdirSync(dir, { recursive: true });
          rmSync(rc, { force: true });
          appendFileSync(log, ''); // so its size is where this run's output starts
          const size = statSync(log).size;
          appendFileSync(log, `$ agentctl ${argv.join(' ')}\n`);
          return size;
        });
        const unit = unitName(id, job.attemptsMade + 1);
        yield* Effect.promise(() => host.run(['systemctl', 'reset-failed', unit]));
        const { code, out } = yield* Effect.promise(() =>
          host.run(unitCommand(unit, log, rc, host.agentctl, argv, props)),
        );
        if (code !== 0) {
          yield* Effect.sync(() => {
            appendFileSync(log, `could not start: ${out.slice(-300)}\n`);
          });
          return yield* Effect.fail(new UnitNotStarted({ why: out.slice(-300) }));
        }
        const started: UnitRun = { unit, rc, log, from, startedMs: now() };
        yield* Effect.promise(() => job.updateData({ ...(job.data as object), run: started }));
        return started;
      });

    // Waits for the run's exit code; fails when the unit went away without one (the host restarted mid-run).
    const follow = (run: UnitRun, pollMs: number) =>
      Effect.gen(function* following() {
        for (;;) {
          if (existsSync(run.rc)) {
            const code = exitCodeOf(readFileSync(run.rc, 'utf8'));
            yield* Effect.sync(() => {
              rmSync(run.rc, { force: true });
            });
            const ended: Ended = { code, output: output(run) };
            return ended;
          }
          const active = yield* Effect.promise(() => unitActive(host.run, run.unit));
          if (!active && now() - run.startedMs >= LOST_AFTER_MS) {
            // the exit code may have landed between the two looks
            if (existsSync(run.rc)) continue;
            return yield* Effect.fail(new UnitLost());
          }
          yield* Effect.tryPromise({ try: () => idle(pollMs), catch: (error) => error as Error });
        }
      });

    const forget = (job: Job) =>
      Effect.promise(() => {
        const { run: _done, ...rest } = job.data as { run?: unknown };
        return job.updateData(rest);
      });

    return {
      command,
      run: (job, argv, pollMs = 2000, props = []) =>
        Effect.gen(function* running() {
          const kept = UnitRun.safeParse((job.data as { run?: unknown }).run);
          const run = kept.success ? kept.data : yield* start(job, argv, props);
          const ended = yield* follow(run, pollMs).pipe(
            Effect.catch((error: RunFailed) =>
              Effect.gen(function* stopped() {
                // a restart: the run goes on, and the job follows it again after
                if (error instanceof ReleasedError) return yield* Effect.fail(error);
                if (error instanceof CancelledError) {
                  yield* Effect.promise(() => host.run(['systemctl', 'stop', run.unit]));
                }
                yield* forget(job);
                return yield* Effect.fail(error);
              }),
            ),
          );
          yield* forget(job);
          return ended;
        }),
      log: (jobId, bytes) =>
        Effect.sync(() => {
          try {
            const all = readFileSync(logPath(host, jobId));
            return all.subarray(Math.max(0, all.length - bytes)).toString('utf8');
          } catch {
            return '';
          }
        }),
      writeLog: (jobId, text) =>
        Effect.sync(() => {
          mkdirSync(join(host.paths.watch, 'jobs'), { recursive: true });
          writeFileSync(logPath(host, jobId), text);
        }),
      hasLog: (jobId) => Effect.sync(() => existsSync(logPath(host, jobId))),
      appendLog: (jobId, text) =>
        Effect.sync(() => {
          appendFileSync(logPath(host, jobId), text);
        }),
      conversionState: (disk) =>
        Effect.sync(() => {
          try {
            return JSON.parse(readFileSync(join(host.paths.state, `convert-${disk}.json`), 'utf8')) as Record<
              string,
              unknown
            >;
          } catch {
            return undefined;
          }
        }),
    };
  }

  static readonly layer: Layer.Layer<DeploysApplierService, never, HostContext> = Layer.effect(
    DeploysApplierService,
    Effect.map(HostContext, (host) => DeploysApplierService.make(host)),
  );
}
