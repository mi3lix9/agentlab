import { expect, test } from 'bun:test';
import { MISSING, runProgram, TIMED_OUT } from '#packages/platform/src/utils/process.ts';

test('a program gives its code and its output, stdout then stderr', async () => {
  const got = await runProgram(['sh', '-c', 'echo out; echo err >&2; exit 3']);
  expect(got).toMatchObject({ code: 3, stdout: 'out\n', stderr: 'err\n', out: 'out\nerr', timedOut: false });
});

test('stdin reaches the program and each stdout line goes to onLine', async () => {
  const lines: string[] = [];
  const got = await runProgram(['cat'], { stdin: 'a\nb', onLine: (line) => lines.push(line) });
  expect(got.out).toBe('a\nb');
  expect(lines).toEqual(['a', 'b']);
});

test('a program that is not there is MISSING, not a throw', async () => {
  const got = await runProgram(['agentlab-no-such-program']);
  expect(got.code).toBe(MISSING);
  expect(got.missing).toBe(true);
  expect(got.out).not.toBe('');
});

test('a timeout kills the program and what it started when it has its own group', async () => {
  const got = await runProgram(['sh', '-c', 'sleep 30 & wait'], { timeoutMs: 100, group: true });
  expect(got).toMatchObject({ code: TIMED_OUT, timedOut: true });
});

test('an abort stops the program', async () => {
  const controller = new AbortController();
  const running = runProgram(['sleep', '30'], { signal: controller.signal });
  controller.abort();
  expect((await running).aborted).toBe('stopped');
});
