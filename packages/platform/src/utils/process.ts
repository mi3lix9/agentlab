// The one way to run a program: its argument list (never a shell line), its exit code and its output, with a timeout,
// an abort signal, stdin and a reader for each line. Apps wrap it only to put the result in their own error type.
import { Effect } from 'effect';
import { SpawnError } from '../io/errors.ts';
import { errorText } from './text.ts';

export const TIMED_OUT = 124; // the code of a command that ran past its timeout (as timeout(1) says it)
export const MISSING = 127; // the code of a program that could not be started (as a shell says it)
const STOP_WAIT_MS = 5_000; // how long an aborted command gets to exit after SIGTERM, and again after SIGKILL

export interface RunOptions {
  timeoutMs?: number; // default 120 s
  stdin?: string;
  cwd?: string;
  env?: Record<string, string | undefined>; // the whole environment of the program; none: this process's own
  onLine?: (line: string) => void; // each line of stdout as it comes
  onStderrLine?: (line: string) => void; // each line of stderr as it comes
  signal?: AbortSignal; // aborted: the command is stopped (SIGTERM, then SIGKILL)
  group?: boolean; // its own process group, so a timeout kills what it started too
}

export type Ending = 'stopped' | 'killed' | 'stuck';

export interface Ran {
  code: number; // TIMED_OUT, MISSING, or what the program exited with (1 when a signal ended it)
  stdout: string;
  stderr: string;
  out: string; // stdout then stderr, trimmed; the reason when the program could not start
  timedOut: boolean;
  missing: boolean; // the program could not be started
  aborted: Ending | undefined; // an abort: it exited on SIGTERM, only on SIGKILL, or not at all
}

const exitsWithin = (exited: Promise<number>, ms: number): Effect.Effect<boolean> =>
  Effect.promise(() => exited).pipe(
    Effect.as(true),
    Effect.timeoutOrElse({ duration: ms, orElse: () => Effect.succeed(false) }),
  );

// A stream's whole text, each finished line of it handed to `onLine` on the way.
async function read(stream: ReadableStream<Uint8Array>, onLine?: (line: string) => void): Promise<string> {
  if (!onLine) return new Response(stream).text();
  const decoder = new TextDecoder();
  let all = '';
  let partial = '';
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true });
    all += text;
    const lines = (partial + text).split('\n');
    partial = lines.pop() ?? '';
    for (const line of lines) onLine(line);
  }
  const rest = decoder.decode();
  all += rest;
  if (partial + rest) onLine(partial + rest);
  return all;
}

const ended = (code: number, stdout: string, stderr: string, flags: Partial<Ran> = {}): Ran => ({
  code,
  stdout,
  stderr,
  out: (stdout + stderr).trim(),
  timedOut: false,
  missing: false,
  aborted: undefined,
  ...flags,
});

function kill(proc: Bun.Subprocess, signal: 'SIGTERM' | 'SIGKILL', group: boolean): void {
  try {
    if (group) process.kill(-proc.pid, signal);
    else proc.kill(signal);
  } catch {
    proc.kill(signal); // the group is gone already
  }
}

const start = (argv: readonly string[], opts: RunOptions) =>
  Effect.try({
    try: () =>
      Bun.spawn([...argv], {
        stdin: opts.stdin === undefined ? 'ignore' : new TextEncoder().encode(opts.stdin),
        stdout: 'pipe',
        stderr: 'pipe',
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.group ? { detached: true } : {}),
      }),
    catch: (cause) => new SpawnError({ argv, cause }),
  });

type Proc = Effect.Success<ReturnType<typeof start>>;

// The command killed once `limit` ms pass; it is not waited for further: a child it left behind may hold its output open.
const timeout = (proc: Proc, limit: number, group: boolean) =>
  Effect.sleep(limit).pipe(
    Effect.andThen(
      Effect.sync(() => {
        kill(proc, 'SIGKILL', group);
        return 'timeout' as const;
      }),
    ),
  );

// The command stopped (SIGTERM) once `signal` aborts; no listener is left behind when another end wins.
const abort = (proc: Proc, signal: AbortSignal | undefined, group: boolean) =>
  Effect.callback<'aborted'>((resume) => {
    const onAbort = (): void => {
      kill(proc, 'SIGTERM', group);
      resume(Effect.succeed('aborted'));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    return Effect.sync(() => {
      signal?.removeEventListener('abort', onAbort);
    });
  });

const supervise = (proc: Proc, opts: RunOptions): Effect.Effect<Ran> =>
  Effect.gen(function* running() {
    const group = opts.group ?? false;
    const reading = Effect.promise(() =>
      Promise.all([read(proc.stdout, opts.onLine), read(proc.stderr, opts.onStderrLine), proc.exited]),
    );
    const got = yield* Effect.raceAllFirst([
      reading,
      timeout(proc, opts.timeoutMs ?? 120_000, group),
      abort(proc, opts.signal, group),
    ]);
    if (got === 'timeout') return ended(TIMED_OUT, '', '', { timedOut: true });
    if (got === 'aborted') {
      if (yield* exitsWithin(proc.exited, STOP_WAIT_MS)) return ended(1, '', '', { aborted: 'stopped' });
      kill(proc, 'SIGKILL', group);
      const dead = yield* exitsWithin(proc.exited, STOP_WAIT_MS);
      return ended(1, '', '', { aborted: dead ? 'killed' : 'stuck' });
    }
    const [stdout, stderr, code] = got;
    return ended(code, stdout, stderr);
  });

// A program that could not be started is a result (MISSING), never a failure.
export const runProgramEffect = (argv: readonly string[], opts: RunOptions = {}): Effect.Effect<Ran> =>
  start(argv, opts).pipe(
    Effect.matchEffect({
      onFailure: (failed) => {
        const why = errorText(failed.cause);
        return Effect.succeed(ended(MISSING, '', why, { out: why, missing: true }));
      },
      onSuccess: (proc) => supervise(proc, opts),
    }),
  );

export function runProgram(argv: readonly string[], opts: RunOptions = {}): Promise<Ran> {
  return Effect.runPromise(runProgramEffect(argv, opts));
}
