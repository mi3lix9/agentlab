// Fakes for the Accounts app's tests: a home of its own, the commands it runs, the sign-in sessions.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logger } from '@agentlab/platform/log';
import type { Ctx } from '#backend/src/core/agent-ctx.ts';
import { agentEnv, pathsOf, type AgentEnv } from '#backend/src/core/utils/agent-env.ts';
import { ModelsT3Service } from '#backend/src/features/models/index.ts';
import { Logins, type Sessions } from '#backend/src/core/utils/logins.ts';
import type { Exec, ExecOptions, Ran, ShellRunner } from '#backend/src/core/shell.ts';

export class FakeShell implements ShellRunner {
  ran: string[] = [];
  execs: { argv: string[]; opts: ExecOptions }[] = [];
  replies = new Map<string, Ran>(); // command prefix -> what it prints
  answer: (argv: string[], opts: ExecOptions) => Exec | undefined = () => undefined;

  run(cmd: string): Promise<Ran> {
    this.ran.push(cmd);
    for (const [prefix, reply] of this.replies) if (cmd.startsWith(prefix)) return Promise.resolve(reply);
    return Promise.resolve({ code: 0, out: '' });
  }

  exec(argv: string[], opts: ExecOptions = {}): Promise<Exec> {
    this.execs.push({ argv, opts });
    return Promise.resolve(this.answer(argv, opts) ?? { code: 0, stdout: '', stderr: '' });
  }
}

export class FakeSessions implements Sessions {
  screens = new Map<string, string>(); // flow -> its screen while its session runs
  calls: string[][] = [];

  active(flow: string): Promise<boolean> {
    return Promise.resolve(this.screens.has(flow));
  }
  screen(flow: string): Promise<string> {
    return Promise.resolve(this.screens.get(flow) ?? '');
  }
  start(flow: string, cmd: string): Promise<void> {
    this.calls.push(['start', flow, cmd]);
    this.screens.set(flow, '');
    return Promise.resolve();
  }
  stop(flow: string): Promise<void> {
    this.calls.push(['stop', flow]);
    this.screens.delete(flow);
    return Promise.resolve();
  }
  type(flow: string, text: string): Promise<void> {
    this.calls.push(['type', flow, text]);
    return Promise.resolve();
  }
  key(flow: string, name: string): Promise<void> {
    this.calls.push(['key', flow, name]);
    return Promise.resolve();
  }
}

export const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

export interface TestCtx extends Ctx {
  sh: FakeShell;
  sessions: FakeSessions;
}

export function testCtx(env: Partial<AgentEnv> = {}): TestCtx {
  const home = mkdtempSync(join(tmpdir(), 'agent-home-'));
  // installed and starting, as in the image; a test of a missing one names another path
  const program = join(home, 'codebase-memory-mcp');
  writeFileSync(program, '#!/bin/sh\necho "codebase-memory-mcp 0.12.1"\n', { mode: 0o755 });
  const base = {
    ...agentEnv({
      HOME: home,
      AGENT_ID: 'sara',
      AGENT_OWNER: 'sara@example.com',
      AGENT_CODEBASE_MEMORY: program,
      AGENT_APPROVERS: join(home, 'approvers'), // empty: nothing is approved unless a test writes a key there
    }),
    ...env,
  };
  const paths = { ...pathsOf(home, base.codexHome), ghWired: join(home, 'gh-post-done'), flash: join(home, 'flash') };
  const sessions = new FakeSessions();
  const ctx: TestCtx = {
    env: base,
    paths,
    sh: new FakeShell(),
    sessions,
    logins: new Logins(sessions),
    log: quiet,
    t3: ModelsT3Service.make(() => ctx),
    now: () => Date.now(),
    fetch: () => Promise.reject(new Error('no network in tests')),
  };
  return ctx;
}

export const LATE = Symbol('late');

// What `work` settles to, or LATE when it takes longer than ms.
export async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => {
      resolve(LATE);
    }, ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

// Stops what a test world started (pipeline steps, mention runs), waits for it to end, then closes its database; one
// still going after the stop fails the test instead of reaching tests that run after it.
export async function stopAll(
  stopping: AbortController,
  started: Promise<unknown>[],
  close: () => void,
): Promise<void> {
  stopping.abort();
  const ended = await within(Promise.allSettled(started), 2000);
  close();
  if (ended === LATE) throw new Error('a loop went on after its test stopped it');
}

export async function until<T>(read: () => Promise<T> | T, ok: (value: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() > end) return value;
    await Bun.sleep(25);
  }
}

export { fakeT3Mcp, type FakeMcp } from '#tests/support/t3/testing.ts';

// What is at path in parsed JSON or TOML, or undefined.
export function dig(value: unknown, ...path: (string | number)[]): unknown {
  let at = value;
  for (const key of path) {
    if (typeof at !== 'object' || at === null) return undefined;
    at = (at as Record<string | number, unknown>)[key];
  }
  return at;
}

// `t3 auth session issue` hands out the fake endpoint's token; revoking it is noted.
export function t3Sessions(sh: FakeShell): void {
  const before = sh.answer;
  sh.answer = (argv, opts) => {
    if (argv[1] === 'auth' && argv[3] === 'issue')
      return { code: 0, stdout: JSON.stringify({ token: 't0k', sessionId: 's1' }), stderr: '' };
    return before(argv, opts);
  };
}
