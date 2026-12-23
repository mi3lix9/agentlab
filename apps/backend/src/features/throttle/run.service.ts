// The agent's end of the throttle: runs one heavy command (a build, a test run, an install) the throttle shim sent
// here, once the host's broker says go, and reports its peak memory. Without a live broker it waits until this agent's
// own memory has room. Its output is the command's own, so it writes no log event: only a line about a long wait, and
// each job's line in the spool's history (utils/history.ts).
import { randomBytes } from 'node:crypto';
import { utimesSync } from 'node:fs';
import { join } from 'node:path';
import { writeErr } from '@agentlab/platform/io/stdio';
import { spoolFiles } from '@agentlab/platform/requests/spool';
import { rm, writeFile } from '@agentlab/platform/files/fs';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { ThrottleProcService } from './proc.service.ts';
import { ThrottleSpoolService } from './spool.service.ts';
import {
  DAEMON_TOOLS,
  defaults,
  describe,
  FALLBACK_ESTIMATE_MB,
  LOCAL_HEADROOM_MB,
  SIGNALS,
  type Options,
} from './utils/throttle-run.ts';
import { addWait, longestHold, noWaits, shortCommand, type JobRecord, type Waits } from './utils/history.ts';
import * as spool from './utils/spool.ts';

const SAY_WAIT_MS = 10 * SECOND_MS; // a longer wait is said on stderr

export type Outcome = number | NodeJS.Signals; // how the command ended: its exit code, or the signal

interface Run {
  readonly run: (argv: readonly string[]) => Effect.Effect<Outcome, CheckFailed>; // <tool> <real tool> <args...>
  // Waits for a go -> the broker's job id (undefined when the local check decided); `waits` notes what held it.
  readonly admit: (
    tool: string,
    signature: string,
    label: string,
    deadline: number,
    waits?: Waits,
  ) => Effect.Effect<string | undefined>;
  // -> [exit code, or the signal that ended it; peak MB]
  readonly runMeasured: (argv: readonly string[], id: string | undefined) => Effect.Effect<[Outcome, number]>;
  readonly report: (id: string, tool: string, signature: string, peak: number) => Effect.Effect<void>;
}

export class ThrottleRunService extends Context.Service<ThrottleRunService, Run>()(
  'agentlab/throttle/ThrottleRunService',
) {
  static make(o: Options): Effect.Effect<Run, never, ThrottleProcService | ThrottleSpoolService> {
    return Effect.gen(function* make() {
      const proc = yield* ThrottleProcService;
      const spools = yield* ThrottleSpoolService;
      const spoolOf = (): spool.SpoolDir => spools.plainDir(o.spool);

      const waitLocally = (deadline: number, waits: Waits) =>
        Effect.gen(function* waiting() {
          while ((yield* proc.ownRoomMb(o.cgroup)) - LOCAL_HEADROOM_MB < FALLBACK_ESTIMATE_MB) {
            const before = o.now();
            if (before >= deadline) {
              waits.forced = true;
              return;
            }
            yield* o.sleep(2000);
            addWait(waits, 'agent memory', o.now() - before);
          }
        });

      const waitForBroker = (id: string, deadline: number, waits: Waits) =>
        Effect.gen(function* waiting() {
          let lastTouch = 0;
          while (o.now() < deadline) {
            if (spool.answered(spoolOf(), id)) return;
            if (!spool.brokerAlive(spoolOf(), o.now())) {
              yield* waitLocally(deadline, waits);
              return;
            }
            if (o.now() - lastTouch > 5 * SECOND_MS) {
              // the broker reaps jobs that stop touching
              const now = new Date();
              yield* Effect.sync(() => {
                utimesSync(join(o.spool, spoolFiles.job(id)), now, now);
              });
              lastTouch = o.now();
            }
            const before = o.now();
            yield* o.sleep(500);
            addWait(waits, spool.heldBy(spoolOf(), id), o.now() - before);
          }
          waits.forced = true;
        });

      const admit: Run['admit'] = (tool, signature, label, deadline, waits = noWaits()) =>
        Effect.gen(function* admitting() {
          if (!spool.brokerAlive(spoolOf(), o.now())) {
            yield* waitLocally(deadline, waits);
            return undefined;
          }
          const id = randomBytes(6).toString('hex');
          yield* Effect.sync(() => {
            spool.post(spoolOf(), id, { signature, tool, label, created: o.now() });
          });
          yield* waitForBroker(id, deadline, waits);
          return id;
        });

      const runMeasured: Run['runMeasured'] = (argv, id) =>
        Effect.gen(function* measuring() {
          const child = Bun.spawn(['nice', '-n', '19', ...argv], { stdio: ['inherit', 'inherit', 'inherit'] });
          const forward = (signal: NodeJS.Signals): void => {
            child.kill(signal);
          };
          for (const s of SIGNALS) process.on(s, forward);
          let peak = 0;
          yield* Effect.gen(function* watching() {
            for (let ended = false; !ended;) {
              const rss = yield* proc.treeRssMb(child.pid, o.proc);
              peak = Math.max(peak, rss);
              if (id) spool.running(spoolOf(), id, rss);
              ended = yield* Effect.raceFirst(
                Effect.sleep(1000).pipe(Effect.as(false)),
                Effect.promise(() => child.exited).pipe(Effect.as(true)),
              );
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                for (const s of SIGNALS) process.off(s, forward);
              }),
            ),
          );
          const code = yield* Effect.promise(() => child.exited);
          return [child.signalCode ?? code, peak] satisfies [Outcome, number];
        });

      const report: Run['report'] = (id, tool, signature, peak) =>
        Effect.sync(() => {
          spool.done(spoolOf(), id, signature, DAEMON_TOOLS.has(tool) ? null : peak);
        });

      const run: Run['run'] = (argv) =>
        Effect.gen(function* running() {
          const [tool = '', real = '', ...args] = argv;
          // a no-op, not an ignore: the child still gets Ctrl-C from the terminal, and this waits for it
          const ignore = (): void => undefined;
          process.on('SIGINT', ignore);
          process.on('SIGQUIT', ignore);
          const [signature, label] = describe(tool, args, yield* proc.project(o.cwd));
          const maxWait = spool.maxWaitMs(spoolOf());
          const asked = o.now();
          const waits = noWaits();
          // no spool to write: run anyway
          const id = yield* admit(tool, signature, label, asked + maxWait, waits).pipe(
            Effect.catchDefect(() => Effect.succeed(undefined)),
          );
          const refused = id ? spool.refusedWhy(spoolOf(), id) : undefined;
          if (refused !== undefined) {
            writeErr(`${refused}\n`);
            return 1;
          }
          const leader = join(o.spool, `pid-${process.pid}`); // the shim skips the gate below this process
          // no spool folder: nothing to mark
          yield* Effect.ignore(writeFile(leader, ''));
          const started = o.now();
          const waited = started - asked;
          const why = longestHold(waits);
          if (waited > SAY_WAIT_MS)
            writeErr(`throttle: waited ${Math.round(waited / SECOND_MS)} s${why ? ` for ${why}` : ''}\n`);
          const result = yield* runMeasured([real, ...args], id).pipe(
            Effect.ensuring(Effect.ignore(rm(leader, { force: true }))),
          );
          const entry: JobRecord = {
            asked: new Date(asked).toISOString(),
            tool,
            command: shortCommand(tool, args),
            waited_ms: waited,
            ran_ms: o.now() - started,
            held_by: why,
            forced: waits.forced,
          };
          // a lost line never changes how the command ended
          yield* spools.record(o.spool, entry).pipe(Effect.catchDefect(() => Effect.void));
          if (id) yield* report(id, tool, signature, result[1]).pipe(Effect.catchDefect(() => Effect.void)); // the broker learns nothing this time
          return result[0];
        }).pipe(Effect.catchDefect((defect) => Effect.fail(failing('throttle run')(defect))));

      return { run, admit, runMeasured, report };
    });
  }

  static layer(options: Options = defaults()): Layer.Layer<ThrottleRunService> {
    return Layer.effect(
      ThrottleRunService,
      Effect.map(this.make(options), (run) => this.of(run)),
    ).pipe(Layer.provide(Layer.mergeAll(ThrottleProcService.layer, ThrottleSpoolService.layer)));
  }
}
