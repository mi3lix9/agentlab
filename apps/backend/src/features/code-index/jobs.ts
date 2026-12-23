// The code index's runs: the indexer spawned at the lowest priority and stopped at its limits, and the loop that queues
// the repositories due.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { handle, type Handler } from '@agentlab/platform/queue';
import { errorText } from '@agentlab/platform/utils/text';
import { AgentCtx, type Ctx } from '@/core/agent-ctx.ts';
import { removeTree } from '@/core/files.ts';
import { IndexQueue } from '@/core/queue.ts';
import { Runner as EffectRunner, type RunApi } from '@/core/runner.ts';
import { every } from '@/core/utils/loop.ts';
import { followInstalled, serverEnv } from './utils/codeindex.ts';
import { codeIndex, codeIndexNightly } from './utils/defs.ts';
import {
  clearIndexQueue,
  due,
  enqueue,
  EXIT_MISSING,
  lowest,
  LOOP_MS,
  MARK,
  memoryCeilingMb,
  RUN_LIMIT_MS,
  runIndex,
  runMemoryMb,
  runPids,
  scheduleNightly,
  WATCH_MS,
  type Limits,
  type Runner,
} from './utils/job.ts';

export { CODE_INDEX, codeIndex, codeIndexNightly } from './utils/defs.ts';

interface Runners {
  // a runner of `command` (codebase-memory-mcp, or a stand-in in tests) that is stopped at its limits. Each run gets a
  // daemon of its own (CBM_RUNTIME_DIR): a chat's daemon would build it outside our priority and memory watch
  readonly spawnRunner: (command: readonly string[], limits: () => Limits, env?: Record<string, string>) => Runner;
  readonly realRunner: (ctx: Ctx) => Runner;
}

interface Runs extends Runners {
  // the index job and the nightly one, for the code-index queue's worker (one index at a time: each takes minutes of CPU)
  readonly handlers: readonly Handler[];
  // before the worker: the queue emptied, so each due build is queued at once (the index loop queues them again right away)
  readonly clear: Effect.Effect<void>;
  // the nightly update, scheduled on the queue
  readonly nightly: Effect.Effect<void>;
  // each minute: the repositories due get their job (a repository already waiting is not added twice), and the server
  // follows the program appearing or going (the host agent's installs after its Accounts app started)
  readonly indexing: Effect.Effect<never>;
}

export class CodeIndexJobs extends Context.Service<CodeIndexJobs, Runs>()('agentlab/code-index/CodeIndexJobs') {
  static make(execute: RunApi['promise']): Runners {
    const spawnRunner: Runs['spawnRunner'] =
      (command, limits, env = {}) =>
      (argv, cancelled) =>
        execute(
          Effect.promise(async () => {
            const { limitMs, memoryMb, watchMs = WATCH_MS } = limits();
            const run = randomUUID();
            const runtime = mkdtempSync(join(tmpdir(), 'code-index-'));
            let proc;
            try {
              proc = Bun.spawn([...command, ...argv], {
                env: { ...process.env, ...env, CBM_RUNTIME_DIR: runtime, [MARK]: run },
                stdin: 'ignore',
                stdout: 'pipe',
                stderr: 'pipe',
                detached: true, // its own process group: a cancel, the time limit or our exit ends all of it
              });
            } catch (error) {
              removeTree(runtime);
              return { code: EXIT_MISSING, out: errorText(error) };
            }
            const stop = (): void => {
              for (const pid of [-proc.pid, ...runPids(run)]) {
                try {
                  process.kill(pid, 'SIGKILL');
                } catch {
                  // already gone
                }
              }
            };
            cancelled.addEventListener('abort', stop, { once: true });
            process.once('exit', stop);
            const late = { timedOut: false, oom: false };
            const timer = setTimeout(() => {
              late.timedOut = true;
              stop();
            }, limitMs);
            // the container's cgroup is read-only and its own budget setting is no ceiling, so the memory is watched
            // from here
            const watch = setInterval(() => {
              if (runMemoryMb(runPids(run)) <= memoryMb) return;
              late.oom = true;
              stop();
            }, watchMs);
            const [stdout, stderr] = await Promise.all([
              new Response(proc.stdout).text(),
              new Response(proc.stderr).text(),
            ]);
            const code = await proc.exited;
            clearTimeout(timer);
            clearInterval(watch);
            if (late.oom || late.timedOut || cancelled.aborted) stop(); // its daemon and worker too
            cancelled.removeEventListener('abort', stop);
            process.removeListener('exit', stop);
            removeTree(runtime);
            const tail = stderr.trim().split('\n').slice(-20).join('\n');
            const why = late.oom
              ? `killed over its ${memoryMb} MB memory ceiling`
              : late.timedOut
                ? `stopped after ${Math.round(limitMs / 1000)} s, still running`
                : '';
            return { code, out: `${why}\n${tail}`.trim(), stdout, oom: late.oom };
          }),
        );

    return {
      spawnRunner,
      realRunner: (ctx) =>
        spawnRunner(
          lowest(ctx.env.codebaseMemory),
          () => ({ limitMs: RUN_LIMIT_MS, memoryMb: memoryCeilingMb() }),
          serverEnv(ctx),
        ),
    };
  }

  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* layer() {
      const ctx = yield* AgentCtx;
      const queue = yield* IndexQueue;
      const runners = CodeIndexJobs.make((yield* EffectRunner).promise);
      const followInstall = followInstalled(ctx);
      return {
        ...runners,
        handlers: [
          handle(codeIndex, (data, _job, cancelled) => runIndex(ctx, data, cancelled, runners.realRunner(ctx))),
          handle(codeIndexNightly, async () => {
            if (queue) await enqueue(queue, await due(ctx, true));
          }),
        ],
        clear: queue ? Effect.promise(() => clearIndexQueue(queue)) : Effect.void,
        nightly: queue ? Effect.promise(() => scheduleNightly(queue)) : Effect.void,
        indexing: every(
          LOOP_MS,
          Effect.promise(async () => {
            await followInstall();
            if (queue) await enqueue(queue, await due(ctx));
          }),
          (error) => {
            ctx.log.warn('code index: finding the repositories to index failed:', error);
          },
        ),
      };
    }),
  );
}
