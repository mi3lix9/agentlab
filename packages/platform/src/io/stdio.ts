// The process's own streams and the commands it runs with them: stdin read whole, text to stdout and stderr, and a
// command that inherits all three.
import { Effect } from 'effect';

export const readStdin = (): Promise<string> =>
  Effect.runPromise(Effect.promise(() => new Response(Bun.stdin.stream()).text()));

export const stdinIsTTY = (): boolean => process.stdin.isTTY;

export const writeOut = (text: string): void => {
  process.stdout.write(text);
};

export const writeErr = (text: string): void => {
  process.stderr.write(text);
};

// The exit code of `cmd` run with this process's stdio (in `cwd` when given).
export const spawnInherit = (cmd: string[], cwd?: string): Promise<number> =>
  Effect.runPromise(
    Effect.promise(() => Bun.spawn(cmd, { ...(cwd ? { cwd } : {}), stdio: ['inherit', 'inherit', 'inherit'] }).exited),
  );
