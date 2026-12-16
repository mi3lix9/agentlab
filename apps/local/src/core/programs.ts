// Running other programs: the tunnel's CLI, the system's service manager and the instance's own background process.
import { runProgramEffect, type Ran } from '@agentlab/platform/utils/process';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Deferred, Effect, Layer, type Scope } from 'effect';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { ProgramFailed } from './errors.ts';

// How a followed program ended: it could not be started, or it exited (null: a signal ended it).
export type Ended =
  { readonly kind: 'error'; readonly message: string } | { readonly kind: 'exit'; readonly code: number | null };

// A long-running child whose output is read line by line; it is stopped when the scope closes.
export interface Following {
  readonly ended: Effect.Effect<Ended>;
}

const GRACE_MS = 3000;

export class Programs extends Context.Service<
  Programs,
  {
    // a program to its end (30 s unless told), its stdout and stderr together
    readonly run: (
      command: string,
      args: string[],
      opts?: { env?: Record<string, string>; timeoutMs?: number },
    ) => Effect.Effect<Ran>;
    // a long-running child, both streams read line by line; SIGTERM when the scope closes, SIGKILL after a grace period
    readonly follow: (
      command: string,
      args: string[],
      onLine: (line: string) => void,
      env?: Record<string, string>,
    ) => Effect.Effect<Following, ProgramFailed, Scope.Scope>;
    // a program of its own session that outlives this process, its output appended to a file (nothing ties it to this terminal)
    readonly detach: (command: string, args: string[], logFile: string) => Effect.Effect<void, ProgramFailed>;
    // a program that outlives this process, with no output
    readonly leave: (argv: string[]) => Effect.Effect<void, ProgramFailed>;
  }
>()('agentlab/local/Programs', {
  make: Effect.sync(() => {
    const stop = (child: ChildProcess, ended: Deferred.Deferred<Ended>): Effect.Effect<void> =>
      Effect.gen(function* stopping() {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill('SIGTERM');
        const killed = Effect.sync(() => child.kill('SIGKILL')).pipe(Effect.andThen(Deferred.await(ended)));
        yield* Deferred.await(ended).pipe(Effect.timeoutOrElse({ duration: GRACE_MS, orElse: () => killed }));
      });

    return {
      run: (command, args, opts = {}) =>
        runProgramEffect([command, ...args], {
          env: { ...process.env, ...opts.env },
          group: true,
          timeoutMs: opts.timeoutMs ?? 30_000,
        }),
      follow: (command, args, onLine, env = {}) =>
        Effect.acquireRelease(
          Effect.try({
            try: () => {
              const ended = Deferred.makeUnsafe<Ended>();
              const child = spawn(command, args, {
                env: { ...process.env, ...env },
                stdio: ['ignore', 'pipe', 'pipe'],
              });
              for (const stream of [child.stdout, child.stderr]) {
                let rest = '';
                stream.on('data', (chunk: Buffer) => {
                  const lines = (rest + chunk.toString()).split(/\r?\n/);
                  rest = lines.pop() ?? '';
                  for (const line of lines) if (line.trim()) onLine(line);
                });
              }
              child.once('error', (error) => {
                Deferred.doneUnsafe(ended, Effect.succeed({ kind: 'error', message: error.message }));
              });
              child.once('exit', (code) => {
                Deferred.doneUnsafe(ended, Effect.succeed({ kind: 'exit', code }));
              });
              return { child, ended };
            },
            catch: (error) => new ProgramFailed({ message: errorText(error) }),
          }),
          ({ child, ended }) => stop(child, ended),
        ).pipe(Effect.map(({ ended }): Following => ({ ended: Deferred.await(ended) }))),
      detach: (command, args, logFile) =>
        Effect.try({
          try: () => {
            const out = openSync(logFile, 'a', 0o600);
            try {
              // detached: its own session (setsid) on Linux and macOS, no console on Windows
              spawn(command, args, {
                detached: true,
                windowsHide: true,
                stdio: ['ignore', out, out],
                env: process.env,
              }).unref();
            } finally {
              closeSync(out);
            }
          },
          catch: (error) => new ProgramFailed({ message: errorText(error) }),
        }),
      leave: (argv) =>
        Effect.try({
          try: () => {
            Bun.spawn(argv, { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true }).unref();
          },
          catch: (error) => new ProgramFailed({ message: errorText(error) }),
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
