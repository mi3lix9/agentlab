// Commands the Accounts app runs: the CLIs it signs in and configures (claude, codex, gh, t3, tmux, supervisorctl).
// `Shell` is the service; `realShell` is its promise form, which the app's context (and the tests' fakes) hold.
import {
  runProgram,
  runProgramEffect,
  type Ran as ProgramRan,
  type RunOptions as ProgramOptions,
} from '@agentlab/platform/utils/process';
import { Context, Effect, Layer } from 'effect';

export interface Ran {
  code: number; // 124 when it timed out
  out: string; // stdout and stderr as they came, trimmed
}

export interface Exec {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  input?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export interface ShellApi {
  // a command line in a login shell (the agent's PATH and env), killed with its children on timeout
  run(cmd: string, timeoutMs?: number): Effect.Effect<Ran>;
  // a program and its arguments, without a shell
  exec(argv: string[], opts?: ExecOptions): Effect.Effect<Exec>;
}

// The promise form: what the Accounts app's context holds and the tests replace with a fake.
export interface ShellRunner {
  run(cmd: string, timeoutMs?: number): Promise<Ran>;
  exec(argv: string[], opts?: ExecOptions): Promise<Exec>;
}

const programOptions = (opts: ExecOptions): ProgramOptions => ({
  group: true, // its own process group, so a timeout kills what it started too
  timeoutMs: opts.timeoutMs ?? 20_000,
  ...(opts.input === undefined ? {} : { stdin: opts.input }),
  ...(opts.cwd ? { cwd: opts.cwd } : {}),
  ...(opts.env ? { env: opts.env } : {}),
});

const execOf = (got: ProgramRan): Exec => ({ code: got.code, stdout: got.stdout, stderr: got.stderr });

const lineOf = (cmd: string): string[] => ['bash', '-lc', `exec 2>&1\n${cmd}`];

const ranOf = (done: Exec): Ran => ({ code: done.code, out: done.code === 124 ? '' : done.stdout.trim() });

export class Shell extends Context.Service<Shell, ShellApi>()('agentlab/Shell') {
  static make(): ShellApi {
    return {
      run: (cmd, timeoutMs = 20_000) =>
        Effect.map(runProgramEffect(lineOf(cmd), programOptions({ timeoutMs })), (got) => ranOf(execOf(got))),
      exec: (argv, opts = {}) => Effect.map(runProgramEffect(argv, programOptions(opts)), execOf),
    };
  }

  static layer: Layer.Layer<Shell> = Layer.sync(Shell, () => Shell.make());
}

export const realShell: ShellRunner = {
  run: async (cmd, timeoutMs = 20_000) => ranOf(execOf(await runProgram(lineOf(cmd), programOptions({ timeoutMs })))),
  exec: async (argv, opts = {}) => execOf(await runProgram(argv, programOptions(opts))),
};

export function shQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}
