// Commands the host runs, always as an argument list (never a shell line), with their exit code and combined output.
// `Run` is the service; `run` below it is what the code that is not on Effect yet calls.
import {
  runProgram,
  runProgramEffect,
  type Ran as ProgramRan,
  type RunOptions as ProgramOptions,
} from '@agentlab/platform/utils/process';
import { Context, Effect, Layer } from 'effect';

export interface Ran {
  code: number;
  out: string; // stdout then stderr, trimmed
}

export interface RunOptions {
  timeoutMs?: number;
  stdin?: string;
  env?: Record<string, string>;
  cwd?: string;
  onLine?: (line: string) => void; // each line of stdout as it comes
  signal?: AbortSignal; // a cancelled job: the command is killed
}

const STOP_WAIT_S = 5; // how long a cancelled command gets to exit after SIGTERM, and again after SIGKILL

// A command run as a promise: what the host's checks and jobs are handed, and what their tests replace.
export type Runner = (cmd: readonly string[], opts?: RunOptions) => Promise<Ran>;

export interface RunApi {
  // a command that could not be started, timed out or was stopped is a result with its code, never a failure
  run(cmd: readonly string[], opts?: RunOptions): Effect.Effect<Ran>;
}

const programOptions = (opts: RunOptions): ProgramOptions => {
  const options: ProgramOptions = { ...opts, timeoutMs: opts.timeoutMs ?? 120_000 };
  if (opts.env) options.env = { ...process.env, ...opts.env };
  return options;
};

const ranOf = (cmd: readonly string[], limit: number, got: ProgramRan): Ran => {
  const line = cmd.join(' ');
  if (got.timedOut) return { code: 1, out: `TimeoutExpired: ${line} took over ${limit / 1000} s` };
  if (got.aborted === 'stopped') return { code: 1, out: `Cancelled: ${line} was stopped` };
  if (got.aborted) {
    const end = got.aborted === 'killed' ? 'was killed' : 'was sent SIGKILL and has not exited yet';
    return { code: 1, out: `Cancelled: ${line} ignored SIGTERM for ${STOP_WAIT_S} s and ${end}` };
  }
  return { code: got.code, out: got.out };
};

export class Run extends Context.Service<Run, RunApi>()('agentlab/Run') {
  static make(): RunApi {
    return {
      run: (cmd, opts = {}) => {
        const options = programOptions(opts);
        return Effect.map(runProgramEffect(cmd, options), (got) => ranOf(cmd, options.timeoutMs ?? 0, got));
      },
    };
  }

  static layer: Layer.Layer<Run> = Layer.sync(Run, () => Run.make());
}

export const run: Runner = async (cmd, opts = {}) => {
  const options = programOptions(opts);
  return ranOf(cmd, options.timeoutMs ?? 0, await runProgram(cmd, options));
};

export async function unitActive(runner: Runner, unit: string): Promise<boolean> {
  return (await runner(['systemctl', 'is-active', unit])).out === 'active';
}

export async function startUnit(runner: Runner, unit: string): Promise<Ran> {
  await runner(['systemctl', 'reset-failed', unit]);
  return runner(['systemctl', 'start', '--no-block', unit]);
}
