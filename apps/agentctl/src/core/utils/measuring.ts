// The platform's measuring (docker system df, du) runs its commands through a synchronous runner: this one is Util's, so
// what a test's Util answers is what gets measured.
import type { Run } from '@agentlab/platform/storage/measure';
import { Effect } from 'effect';
import type { UtilApi } from '@/core/util.ts';

// The stdout of what Util runs; a timeout answers 124.
export const measuring =
  (util: UtilApi): Run =>
  (argv, timeoutMs) => {
    const ran = util.run(argv, {
      check: false,
      stdoutOnly: true,
      ...(timeoutMs === undefined ? {} : { timeout: timeoutMs / 1000 }),
    });
    const [code, out] = Effect.runSync(Effect.orElseSucceed(ran, (): [number, string] => [124, '']));
    return { code, out };
  };
