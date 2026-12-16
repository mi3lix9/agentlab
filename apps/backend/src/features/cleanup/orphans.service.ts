// The agent's side of the cleanup: stops orphans (processes re-parented to init, not supervisord's) that used no CPU
// for JANITOR_IDLE_MINUTES. A look is the agent-worker's `janitor` job; what it saw stays in the service between looks.
import { readdirSync, readFileSync } from 'node:fs';
import { Context, Effect, Layer } from 'effect';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { SUPERVISOR, ToolboxExecService, type Exec } from '@/features/toolbox/index.ts';
import { idleMs, Janitor, procOf, supervisedOf, type Proc } from './utils/orphans.ts';

export interface CleanupOrphans {
  readonly look: Effect.Effect<number[], CheckFailed>; // the pids it stopped
  // a process's parent, start time, CPU ticks and command line; undefined for a kernel thread (no command line)
  readonly readProc: (pid: string, proc?: string) => Proc | undefined;
  // processes whose parent is init, other than init itself
  readonly orphans: (proc?: string) => Map<number, Proc>;
  readonly supervised: () => Effect.Effect<Set<number>, CheckFailed>;
}

export class CleanupOrphansService extends Context.Service<CleanupOrphansService, CleanupOrphans>()(
  'agentlab/cleanup/CleanupOrphansService',
) {
  static make(run: Exec, idle: number = idleMs(), kill?: (pid: number) => void): CleanupOrphans {
    const janitor = new Janitor(idle, kill);

    const readProc = (pid: string, proc = '/proc'): Proc | undefined =>
      procOf(pid, readFileSync(`${proc}/${pid}/stat`, 'utf8'), readFileSync(`${proc}/${pid}/cmdline`).toString('utf8'));

    const orphans = (proc = '/proc'): Map<number, Proc> => {
      const out = new Map<number, Proc>();
      for (const name of readdirSync(proc)) {
        if (!/^\d+$/.test(name) || name === '1') continue;
        let info: Proc | undefined;
        try {
          info = readProc(name, proc);
        } catch {
          continue; // gone, or unreadable
        }
        if (info?.parent === 1) out.set(Number(name), info);
      }
      return out;
    };

    const supervised = (): Effect.Effect<Set<number>, CheckFailed> =>
      run([...SUPERVISOR, 'pid', 'all']).pipe(
        Effect.map((ran) => supervisedOf(ran.stdout)),
        Effect.mapError(failing('orphans')),
      );

    return {
      look: Effect.gen(function* looking() {
        const current = yield* Effect.try({ try: () => orphans(), catch: failing('orphans') });
        return janitor.look(current, yield* supervised());
      }),
      readProc,
      orphans,
      supervised,
    };
  }

  static readonly layer: Layer.Layer<CleanupOrphansService, never, ToolboxExecService> = Layer.effect(
    CleanupOrphansService,
    Effect.gen(function* make() {
      const exec = yield* ToolboxExecService;
      return CleanupOrphansService.of(CleanupOrphansService.make(exec.run));
    }),
  );
}
