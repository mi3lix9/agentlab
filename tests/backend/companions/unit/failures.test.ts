// Failure handling, one owner per meaning: a refused send (chat.must), a message that is gone (chat.gone), background
// work (guarded, later) and lookups that failed (asked again, never cached).
import { bot, fresh, slack } from '#tests/backend/support/companion/harness.ts';
import { companionFiles, companionSource } from '#tests/backend/support/companion/source.ts';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, CallError } from '@agentlab/core';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { z } from 'zod';
import { chat, ChannelAway, CHANNEL_CONNECT_MS, Connecting, useSlack } from '#backend/src/features/channels/index.ts';
import { Service, ServiceLink } from '#backend/src/features/channels/utils/link.ts';
import { AGENT_RESTART_MS, log } from '#tests/backend/support/companion/env.ts';
import { sensing } from '#backend/src/features/companions/index.ts';
import * as requests from '#backend/src/features/cases/utils/requests.ts';
import { away, guarded, later, settled, whenReachable, type Json } from '#backend/src/features/tasks/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
});
afterEach(() => {
  mock.restore();
});

test("a refused send raises with the app's reason, else names what was refused", () => {
  spyOn(chat, 'lastError').mockReturnValue('channel_not_found');
  expect(() => chat.must(null, 'the card')).toThrow(/^channel_not_found$/);
  expect(() => chat.must(null, 'the card')).toThrow(chat.RefusedError);
  spyOn(chat, 'lastError').mockReturnValue('');
  expect(() => chat.must(false, 'the card')).toThrow(/^Slack refused the card$/);
  expect(chat.must('17.5', 'the card')).toBe('17.5');
  expect(chat.must(true, 'the edit')).toBe(true);
});

test("only the app's own gone errors mean a message is gone", () => {
  expect(chat.gone('D_OWNER', "The request to the Slack API failed. {'ok': False, 'error': 'message_not_found'}")).toBe(
    true,
  );
  expect(chat.gone('D_OWNER', 'cant_update_message')).toBe(true);
  expect(chat.gone('D_OWNER', 'edit_window_closed')).toBe(true);
  expect(chat.gone('D_OWNER', "{'ok': False, 'error': 'ratelimited'}")).toBe(false);
  expect(chat.gone('D_OWNER', '')).toBe(false);
});

// Every line the companion's log writes, as text.
function logged(): string[] {
  const lines: string[] = [];
  for (const level of ['info', 'warn', 'error'] as const) {
    spyOn(log, level).mockImplementation((...parts: unknown[]) => {
      lines.push(parts.map(String).join(' '));
    });
  }
  return lines;
}

test('a guarded failure logs its line and stack once per new error, and its recovery once', async () => {
  const lines = logged();
  const broken = (why: string) => () => {
    throw new Error(why);
  };
  await guarded('polls', broken('x'));
  await guarded('polls', broken('x')); // the same error again: already said
  expect(lines.filter((l) => l.startsWith('polls failed:'))).toEqual(['polls failed: Error: x']);
  expect(lines.filter((l) => l.includes('at ')).length).toBe(1); // its stack
  await guarded('polls', broken('y')); // a new error: its line and stack too
  expect(lines.filter((l) => l.startsWith('polls failed:'))).toHaveLength(2);
  await guarded('polls', () => undefined);
  expect(lines.at(-1)).toBe('polls works again');
  await guarded('polls', () => undefined);
  expect(lines.filter((l) => l.includes('works again'))).toHaveLength(1);
});

test('a later job that fails is logged and the next one still runs', async () => {
  const lines = logged();
  let done = false;
  later('lookup', () => {
    throw new Error('ts');
  });
  later('done', () => {
    done = true;
  });
  await settled();
  expect(done).toBe(true);
  expect(lines.some((l) => l.startsWith('lookup failed: Error: ts'))).toBe(true);
});

test('a failed lookup is asked again on the next call', async () => {
  requests.known.clear();
  const calls: string[] = [];
  const info = bot.users.info;
  spyOn(bot.users, 'info').mockImplementation(({ user }: { user: string }): Promise<Json> => {
    calls.push(user);
    if (calls.length === 1) return Promise.reject(new Error('ratelimited'));
    return Promise.resolve({ ok: true, user: { id: user, real_name: 'Alex' } });
  });
  expect(await requests.teamMember('U_ALEX')).toBe(false);
  expect(await requests.teamMember('U_ALEX')).toBe(true);
  expect(await requests.teamMember('U_ALEX')).toBe(true);
  expect(calls).toEqual(['U_ALEX', 'U_ALEX']); // the answer is kept, the failure was not
  bot.users.info = info;
});

test('a call to a service that is restarting is tried again, quietly, and any other error goes straight through', async () => {
  const waits: number[] = [];
  const sleep = (ms: number): Promise<void> => {
    waits.push(ms);
    return Promise.resolve();
  };
  let calls = 0;
  const flaky = (): Promise<string> => {
    calls++;
    return calls < 3
      ? Promise.reject(new Error('Unable to connect. Is the computer able to access the url? ECONNREFUSED'))
      : Promise.resolve('up');
  };
  expect(await whenReachable(flaky, 10, 3000, sleep)).toBe('up');
  expect(waits).toEqual([3000, 3000]);
  // a service that stays down fails after its tries; another error is not retried
  const refused = (): Promise<never> => Promise.reject(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }));
  const down = await whenReachable(refused, 2, 1, sleep).catch((e: unknown) => e);
  expect((down as Error).message).toBe('x');
  const other = mock(() => Promise.reject(new Error('not_in_channel')));
  const gone = await whenReachable(other, 10, 1, sleep).catch((e: unknown) => e);
  expect((gone as Error).message).toBe('not_in_channel');
  expect(other).toHaveBeenCalledTimes(1);
});

// The agent as the companion sees it while its Accounts app or container restarts: one state, said once each way.
describe('an agent that restarts', () => {
  let answering = false;
  const lines = (): string[] => {
    const out: string[] = [];
    for (const level of ['info', 'warn', 'error'] as const) {
      spyOn(log, level).mockImplementation((...parts: unknown[]) => {
        out.push(`${level}: ${parts.map(String).join(' ')}`);
      });
    }
    return out;
  };

  beforeEach(() => {
    mock.restore(); // the harness answers for the agent: these tests ask the real one
    answering = false;
    t3.useFetch((() =>
      answering
        ? Promise.resolve(new Response('{}'))
        : Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch);
  });
  afterEach(() => {
    t3.useFetch(undefined);
  });

  test('its going away and coming back are each one info line, and the ticks that fail meanwhile say nothing', async () => {
    const out = lines();
    const p = new sensing.Pass();
    const unreachable = (): never => {
      throw new Error('tick mcp:x failed: CallError: unreachable');
    };
    await p.step('tasks', unreachable, 'tick one');
    await p.step('tasks', unreachable, 'tick two');
    await t3.prefetch([['t1', '']]);
    expect(await t3.agentUp(true)).toBe(false);
    expect(out.filter((l) => l.startsWith('info:') && l.includes('does not answer'))).toHaveLength(1);
    expect(out.filter((l) => l.startsWith('warn:') || l.startsWith('error:'))).toEqual([]);
    answering = true;
    expect(await t3.agentUp(true)).toBe(true);
    expect(await t3.agentUp(true)).toBe(true);
    expect(out.filter((l) => l.includes('answers again'))).toHaveLength(1);
  });

  test('an error that is not the agent being away still fails its step', async () => {
    const out = lines();
    await new sensing.Pass().step(
      'tasks',
      () => {
        throw new Error('the chat is gone');
      },
      'tick one',
    );
    expect(out.some((l) => l.startsWith('warn:') || l.includes('tick one failed'))).toBe(true);
  });

  test('an agent gone longer than a restart takes is an outage: its errors warn again', async () => {
    const out = lines();
    const now = Date.now();
    expect(await t3.agentUp(true)).toBe(false);
    spyOn(Date, 'now').mockReturnValue(now + AGENT_RESTART_MS + SECOND_MS);
    expect(await t3.restarting(new Error('CallError: unreachable'))).toBe(false);
    await t3.prefetch([['t1', '']]);
    expect(out.some((l) => l.startsWith('warn: T3 read failed'))).toBe(true);
  });

  // every kind of call (a GET, a POST, one with an input) and every way a failure gets logged
  const Calls = {
    look: call({ method: 'GET', path: '/api/look', input: z.object({}), output: z.object({}) }),
    send: call({ method: 'POST', path: '/api/send', input: z.object({ text: z.string() }), output: z.object({}) }),
  };

  test('every call to the agent fails as AgentAway while it restarts, and no log says a word', async () => {
    const out = lines();
    const agent = t3.agentClient(Calls, { timeoutMs: 1000 });
    for (const failed of [agent.look({}), agent.send({ text: 'hi' })]) {
      expect(await failed.catch((e: unknown) => e)).toBeInstanceOf(t3.AgentAway);
    }
    // the work that made the call, however it is started
    await guarded('wait', () => agent.look({}));
    later('listener', () => agent.send({ text: 'hi' }));
    await settled();
    expect(out.filter((l) => l.startsWith('warn:') || l.startsWith('error:'))).toEqual([]);
  });

  test('an error of a call to the agent that is not its restart is as it was, and warns', async () => {
    const out = lines();
    answering = true;
    t3.useFetch((() => Promise.resolve(new Response('{"error":"no such chat"}', { status: 404 }))) as never);
    const error = await t3
      .agentClient(Calls)
      .look({})
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CallError);
    expect(error).not.toBeInstanceOf(t3.AgentAway);
    await guarded('wait', () => t3.agentClient(Calls).look({}));
    expect(out.filter((l) => l.includes('wait failed'))).toHaveLength(1);
  });
});

test('every call the companion makes to the agent goes through t3.agentClient, the one agent-up state', () => {
  const bypasses: string[] = [];
  for (const file of companionFiles()) {
    // the state itself, the address (read, then handed to the client), the start-up line
    if (
      [
        'features/chats/utils/bridge-client.ts',
        'core/companion-config.ts',
        'features/companions/utils/process.ts',
        'main.ts',
      ].includes(file)
    )
      continue;
    const text = companionSource(file);
    if (/\bBRIDGE\b/.test(text)) bypasses.push(`${file} reads the agent's address`);
    if (/\bclient\(/.test(text)) bypasses.push(`${file} builds a client of its own`);
  }
  expect(bypasses).toEqual([]);
});

// A channel that is not live yet: the channels service answers 503 while it connects (after its own restart too).
describe('a channel that is connecting', () => {
  const NOT_LIVE = 'the channel is connecting; try again once it is live';
  const notLive = (): CallError => new CallError(503, NOT_LIVE, '/api/channels/query');
  const lines = (): string[] => {
    const out: string[] = [];
    for (const level of ['info', 'warn', 'error'] as const) {
      spyOn(log, level).mockImplementation((...parts: unknown[]) => {
        out.push(`${level}: ${parts.map(String).join(' ')}`);
      });
    }
    return out;
  };

  test('its going away and coming back are each one info line, and its failures meanwhile are ChannelAway', () => {
    const out = lines();
    const channel = new Connecting('slack-1', log);
    expect(channel.failed(notLive())).toBeInstanceOf(ChannelAway);
    expect(channel.failed(notLive())).toBeInstanceOf(ChannelAway);
    expect(channel.failed(new CallError(0, 'unreachable: ECONNREFUSED', '/x'))).toBeInstanceOf(ChannelAway);
    expect(out).toEqual(['info: slack-1 is not live yet: what needs it waits']);
    channel.worked();
    channel.worked();
    expect(out.filter((l) => l.includes('is live again after'))).toHaveLength(1);
    expect(out.filter((l) => l.startsWith('warn:') || l.startsWith('error:'))).toEqual([]);
  });

  test('any other error is as it was, and a channel connecting past the window is an outage again', () => {
    lines();
    const channel = new Connecting('slack-1', log);
    const other = new CallError(404, 'no such channel', '/x');
    expect(channel.failed(other)).toBe(other);
    expect(channel.failed(new CallError(503, 'the hub is overloaded', '/x'))).toBeInstanceOf(CallError);
    const now = Date.now();
    expect(channel.failed(notLive())).toBeInstanceOf(ChannelAway);
    spyOn(Date, 'now').mockReturnValue(now + CHANNEL_CONNECT_MS + SECOND_MS);
    const late = notLive();
    expect(channel.failed(late)).toBe(late);
  });

  test('a call to the channels service that fails while the channel connects says nothing in any log', async () => {
    const out = lines();
    const dir = mkdtempSync(join(tmpdir(), 'companion-link-'));
    writeFileSync(join(dir, 'key.txt'), 'k\n');
    let live = false;
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        live ? Response.json({ result: null, lookups: [] }) : Response.json({ error: NOT_LIVE }, { status: 503 }),
    });
    try {
      const link = new ServiceLink({
        channel: 'slack-1',
        service: new Service(`http://127.0.0.1:${server.port}`, join(dir, 'key.txt')),
        outbox: {} as never,
        lookups: {} as never,
        log,
      });
      const failed = await link
        .query({ op: 'replies', conversation: 'C1', thread: '1' } as never)
        .catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(ChannelAway);
      expect(await away(failed)).toBe(true);
      await guarded('case conversations', () =>
        link.query({ op: 'replies', conversation: 'C1', thread: '1' } as never),
      );
      await guarded('policy', () => link.policy({ access: [], dryRun: false }));
      expect(out.filter((l) => l.startsWith('warn:') || l.startsWith('error:'))).toEqual([]);
      expect(out.filter((l) => l.includes('is not live yet'))).toHaveLength(1);
      live = true;
      await link.query({ op: 'replies', conversation: 'C1', thread: '1' } as never);
      expect(out.filter((l) => l.includes('is live again after'))).toHaveLength(1);
    } finally {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('work that waits for the channel tries again for a connect, and gives up past it', async () => {
    const waits: number[] = [];
    const sleep = (ms: number): Promise<void> => {
      waits.push(ms);
      return Promise.resolve();
    };
    let calls = 0;
    const flaky = (): Promise<string> => {
      calls++;
      return calls < 4 ? Promise.reject(new ChannelAway('slack-1')) : Promise.resolve('live');
    };
    expect(await whenReachable(flaky, 10, 3000, sleep)).toBe('live');
    expect(waits).toEqual([3000, 3000, 3000]);
    waits.length = 0;
    const gone = (): Promise<never> => {
      throw new ChannelAway('slack-1');
    };
    const never = await whenReachable(gone, 10, 100_000, sleep).catch((e: unknown) => e);
    expect(never).toBeInstanceOf(ChannelAway);
    expect(waits).toHaveLength(Math.ceil(CHANNEL_CONNECT_MS / 100_000));
  });
});
