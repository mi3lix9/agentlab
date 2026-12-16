// T3's server as its supervisord runs it: restarted (an update moves it onto a newer installed version), and whether it
// answers on its port.
import { Effect } from 'effect';
import type { Run } from './cli.ts';
import { T3Refused } from './errors.ts';
import { op } from './op.ts';

export const HEALTH_TIMEOUT_MS = 5_000;

// supervisord's restart of its `t3` program, with the agent's supervisord.conf.
export function restart(exec: Run, conf: string): Effect.Effect<void, T3Refused> {
  return op(
    'restart',
    {},
    Effect.flatMap(
      Effect.promise(() => exec(['supervisorctl', '-c', conf, 'restart', 't3'], { timeoutMs: 120_000 })),
      (done) =>
        done.code === 0
          ? Effect.void
          : Effect.fail(T3Refused.of(`supervisord did not restart T3: ${(done.stderr || done.stdout).trim()}`)),
    ),
  );
}

// T3 at `base` answers its web page.
export function up(base: string, io: { fetch?: typeof fetch } = {}): Effect.Effect<boolean> {
  return Effect.promise(() =>
    (io.fetch ?? fetch)(`${base}/`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) }).then(
      (r) => r.ok,
      () => false,
    ),
  );
}
