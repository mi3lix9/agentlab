import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { toAgent, toDocket } from '@agentlab/core/docket-link';
import { peer, type Channel } from '#packages/platform/src/rpc/link.ts';
import { call, CallError, Done } from '@agentlab/core/rpc';

// Two ends of one socket, in memory; frames arrive asynchronously as they would over a real one.
function pair(): [Channel & { close: () => void }, Channel & { close: () => void }] {
  const make = () => {
    const got: ((text: string) => void)[] = [];
    const closed: (() => void)[] = [];
    return { got, closed };
  };
  const a = make();
  const b = make();
  const end = (mine: typeof a, other: typeof a) => ({
    send: (text: string) => {
      queueMicrotask(() => {
        for (const fn of other.got) fn(text);
      });
    },
    onMessage: (fn: (text: string) => void) => {
      mine.got.push(fn);
    },
    onClose: (fn: () => void) => {
      mine.closed.push(fn);
    },
    close: () => {
      for (const fn of [...a.closed, ...b.closed]) fn();
    },
  });
  return [end(a, b), end(b, a)];
}

const ping = { ping: call({ method: 'POST', path: 'ping', input: z.object({ n: z.number() }), output: Done }) };
const echo = {
  echo: call({
    method: 'POST',
    path: 'echo',
    input: z.object({ text: z.string() }),
    output: z.object({ text: z.string() }),
  }),
};

describe('peer', () => {
  test('each side calls the other over the one channel', async () => {
    const [service, agent] = pair();
    const seen: number[] = [];
    const toService = peer(agent, echo, { echo: ({ text }) => Promise.resolve({ text: text.toUpperCase() }) }, ping);
    const toAgentSide = peer(
      service,
      ping,
      {
        ping: ({ n }) => {
          seen.push(n);
          return Promise.resolve({ ok: true as const });
        },
      },
      echo,
    );
    expect(await toAgentSide.echo({ text: 'hi' })).toEqual({ text: 'HI' });
    expect(await toService.ping({ n: 3 })).toEqual({ ok: true });
    expect(seen).toEqual([3]);
  });

  test('bad input, refusals and crashes reach the caller as CallErrors with their status', async () => {
    const [a, b] = pair();
    const errors: string[] = [];
    peer(
      b,
      echo,
      {
        echo: ({ text }) => {
          if (text === 'no') throw new CallError(403, 'not yours', '');
          return Promise.reject(new Error('boom'));
        },
      },
      {},
      { onError: (path) => errors.push(path) },
    );
    const c = peer(a, {}, {}, echo);
    expect(await c.echo({ text: 'no' }).catch((e: unknown) => e)).toMatchObject({ status: 403, message: 'not yours' });
    expect(await c.echo({ text: 'x' }).catch((e: unknown) => e)).toMatchObject({
      status: 500,
      message: 'internal error',
    });
    expect(errors).toEqual(['echo']);
    // input is checked before it leaves
    expect(() => c.echo({ text: 1 as unknown as string })).toThrow();
  });

  test('calls still waiting when the link closes fail as unreachable, and later ones at once', async () => {
    const [a, b] = pair();
    peer(b, echo, { echo: () => new Promise(() => undefined) }, {});
    const c = peer(a, {}, {}, echo);
    const waiting = c.echo({ text: 'x' }).catch((e: unknown) => e);
    a.close();
    expect(await waiting).toMatchObject({ status: 0 });
    expect(await c.echo({ text: 'y' }).catch((e: unknown) => e)).toMatchObject({ status: 0 });
  });

  test('an answer that breaks the contract is a 502, never a wrong value', async () => {
    const [a, b] = pair();
    const loose = {
      echo: call({ method: 'POST', path: 'echo', input: z.object({ text: z.string() }), output: z.unknown() }),
    };
    peer(b, loose, { echo: () => Promise.resolve({ nope: 1 }) }, {});
    const c = peer(a, {}, {}, echo);
    expect(await c.echo({ text: 'x' }).catch((e: unknown) => e)).toMatchObject({ status: 502 });
  });
});

describe('the Docket link contract', () => {
  test('both directions have distinct paths', () => {
    const paths = [...Object.values(toDocket), ...Object.values(toAgent)].map((c) => c.path);
    expect(new Set(paths).size).toBe(paths.length);
  });

  test('a report names a real stage and a mention run names a companion handle', () => {
    expect(toDocket.report.input.safeParse({ runId: 'r1', stage: 'pr_open', at: 1 }).success).toBe(true);
    expect(toDocket.report.input.safeParse({ runId: 'r1', stage: 'shipped', at: 1 }).success).toBe(false);
    const comment = { id: 'c1', body: '@rev look', by: { kind: 'person', email: 'Sara@Example.com' }, byName: 'Sara' };
    const issue = {
      identifier: 'ENG-1',
      title: 't',
      body: '',
      url: '/docket/ENG-1',
      board: { id: 'b1', key: 'ENG', name: 'Engineering' },
      labels: [],
      priority: 0,
    };
    const parsed = toAgent.runMention.input.parse({ mentionId: 'm1', companion: 'rev', issue, comment });
    expect(parsed.comment.by).toEqual({ kind: 'person', email: 'sara@example.com' });
    expect(toAgent.runMention.input.safeParse({ mentionId: 'm1', companion: 'Rev!', issue, comment }).success).toBe(
      false,
    );
  });
});
