// runAsync's time limit: a command past it is a timeout, however it ends, so an image build stopped for time is never
// mistaken for one that failed (which would hold the build pins and build again).
import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { Failed, TimeoutExpired, type UtilApi } from '#agentctl/src/core/util.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

const util = utilWith();
const runAsync = (cmd: string[], opts: Parameters<UtilApi['runAsync']>[1] = {}): Promise<[number, string]> =>
  Effect.runPromise(util.runAsync(cmd, opts));

describe('runAsync', () => {
  test('a command that handles the stop signal and exits with its own code is still a timeout', async () => {
    // docker build does this: SIGTERM cancels the build and the client exits 130
    const cmd = ['sh', '-c', 'trap "exit 130" TERM; while :; do sleep 0.05; done'];
    const error = await runAsync(cmd, { timeout: 0.3 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TimeoutExpired);
  });

  test('a command that fails before the limit is a failure, not a timeout', async () => {
    const error = await runAsync(['sh', '-c', 'echo broke >&2; exit 3'], { timeout: 5 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Failed);
    expect((error as Error).message).toContain('broke');
  });

  test('a command that finishes in time returns its output', async () => {
    expect(await runAsync(['sh', '-c', 'echo ok'], { timeout: 5 })).toEqual([0, 'ok']);
  });

  test('input goes in on stdin', async () => {
    expect(await runAsync(['cat'], { input: 'a secret\n' })).toEqual([0, 'a secret']);
  });

  test('each line of output, a last one without a newline too, goes to onLine as it is written', async () => {
    const lines: string[] = [];
    const [code, out] = await runAsync(['sh', '-c', 'echo one; echo two >&2; printf three'], {
      onLine: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(lines.toSorted()).toEqual(['one', 'three', 'two']);
    expect(out).toContain('one');
    expect(out).toContain('two');
  });
});
