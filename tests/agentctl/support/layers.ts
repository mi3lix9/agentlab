// What a test hands a service in place of the real commands and files: the real Util with some methods replaced.
import { Effect } from 'effect';
import type { LockApi } from '#agentctl/src/core/lock.ts';
import { Failed, Util, type RunOptions, type UtilApi } from '#agentctl/src/core/util.ts';

// The programs that reach the machine's services, containers and Windows side: a test never runs them for real.
const HOST_PROGRAMS = new Set(['systemctl', 'systemd-run', 'journalctl', 'docker', 'wsl', 'wsl.exe', 'powershell.exe']);

const real = Util.make();

// The real `run`, except that a host program answers as on a bare machine (not running, no output) and is never run.
const run: UtilApi['run'] = (cmd, opts = {}) => {
  if (!HOST_PROGRAMS.has(cmd[0] ?? '')) return real.run(cmd, opts);
  return (opts.check ?? true)
    ? Effect.fail(new Failed(`${cmd.join(' ')} failed (1): not run in a test`))
    : Effect.succeed<[number, string]>([1, '']);
};

export const utilWith = (overrides: Partial<UtilApi> = {}): UtilApi => ({ ...real, run, ...overrides });

export type Answer = [number, string] | undefined;

// A `run` that answers each command line by `answer` (undefined: exit 0, no output) and keeps what it was asked in
// `calls`; with `check` set a non-zero answer fails as the real one does.
export function fakeRun(answer: (cmd: string[], opts: RunOptions) => Answer, calls: string[][] = []): UtilApi['run'] {
  // each run answers when the Effect runs, as the real one does: an Effect run twice asks twice
  return (cmd, opts = {}) =>
    Effect.suspend(() => {
      calls.push(cmd);
      const got = answer(cmd, opts) ?? [0, ''];
      if ((opts.check ?? true) && got[0])
        return Effect.fail(new Failed(`${cmd.join(' ')} failed (${got[0]}): ${got[1]}`));
      return Effect.succeed(got);
    });
}

// A change lock that is never the host's: free for everyone to take, holding and recording nothing.
export const fakeLock = (overrides: Partial<LockApi> = {}): LockApi => ({
  openLock: () => Effect.succeed(99),
  openRead: () => Effect.succeed(undefined),
  tryExclusive: () => Effect.succeed(true),
  tryShared: () => Effect.succeed(true),
  record: () => Effect.void,
  close: () => Effect.void,
  hold: () => Effect.void,
  letGo: Effect.void,
  ...overrides,
});
