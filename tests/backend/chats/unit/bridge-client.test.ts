// The companion's T3 is the agent's Accounts bridge alone: what it sends and what it reads of its chats (t3.ts).
import { fresh, IDLE_RECORD } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { LIMITED, readKey, type Snapshot } from '@agentlab/core/bridge';
import * as time from '@agentlab/platform/io/time';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { aSnapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const calls: { path: string; key: string | null; body: unknown }[] = [];

// A fake agent answering each path with `answers[path]` (a function of the request body, or the answer itself).
function agent(answers: Record<string, unknown>): void {
  const fetcher: Fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ path: url.pathname, key: new Headers(init?.headers).get('x-agent-key'), body });
    const answer = answers[url.pathname];
    const made = typeof answer === 'function' ? (answer as (b: unknown) => unknown)(body) : answer;
    return Promise.resolve(made instanceof Response ? made : Response.json(made ?? { ok: true }));
  };
  t3.useFetch(fetcher as typeof fetch);
}

beforeEach(async () => {
  await fresh();
  mock.restore(); // the harness's spies stand in for what these tests ask of the agent itself
  calls.length = 0;
});
afterEach(() => {
  t3.useFetch(undefined);
  mock.restore();
});

test("a send T3 holds until the chat's step ends comes back queued from the agent's bridge", async () => {
  agent({ '/api/t3/send': { ok: true, delivery: 'queued' } });
  expect(await t3.send('T1', 'and the tests too')).toEqual({ ok: true, delivery: 'queued' });
  expect(calls).toEqual([{ path: '/api/t3/send', key: 'key', body: { thread: 'T1', message: 'and the tests too' } }]);
});

test("a chat the agent's bridge says isn't this companion's comes back refused; any other failure doesn't", async () => {
  let status = 403;
  agent({
    '/api/t3/send': () => Response.json({ error: 'not a chat this companion started' }, { status }),
    '/api/t3/stop': () => Response.json({ error: 'not a chat this companion started' }, { status }),
  });
  expect(await t3.send('T1', 'hi')).toMatchObject({ ok: false, refused: true });
  expect(await t3.stop('T1')).toMatchObject({ ok: false, refused: true });
  status = 502;
  expect(await t3.send('T1', 'hi')).not.toHaveProperty('refused');
});

test('a chat is read with the pass, in one call, and only that pass', async () => {
  const snapshots: Record<string, Snapshot> = {
    [readKey('T1', '0')]: { ...aSnapshot('completed', 'Done.'), running: false },
    [readKey('T2', '0')]: { ...aSnapshot(null), running: true },
  };
  agent({ '/api/t3/read': () => ({ snapshots, open: ['T2'] }) });
  await t3.prefetch([
    ['T1', '0'],
    ['T2', '0'],
  ]);
  expect((await t3.snapshot('T1', '0')).messages[0]?.[2]).toBe('Done.');
  expect((await t3.snapshot('T2', '0')).running).toBe(true);
  expect(await t3.hasOpenRun('T2')).toBe(true);
  expect(await t3.hasOpenRun('T1')).toBe(false);
  expect(calls.map((c) => c.path)).toEqual(['/api/t3/read']); // everything above came from the one read
  t3.forgetBatch();
  await t3.snapshot('T1', '0'); // after the pass, asked for itself
  expect(calls.map((c) => c.path)).toEqual(['/api/t3/read', '/api/t3/read']);
  expect(calls[1]?.body).toEqual({ chats: [['T1', '0']] });
});

test('a pass the agent cannot read leaves each chat asked for itself', async () => {
  agent({ '/api/t3/read': () => Response.json({ error: 'T3 is not reachable' }, { status: 502 }) });
  await t3.prefetch([['T1', '0']]);
  const failed = await t3.snapshot('T1', '0').catch((e: unknown) => e);
  expect(String(failed)).toContain('T3 is not reachable');
});

test('a usage-limit wait is closed when the agent says its chat settled or its restart was cancelled', async () => {
  let closed = 'marked settled in T3';
  agent({ '/api/t3/record': () => ({ ...IDLE_RECORD, pause_closed: closed }) });
  expect(await t3.pauseClosed('settled')).toBe('marked settled in T3');
  closed = '';
  expect(await t3.pauseClosed('waiting')).toBe('');
  closed = 'its restart was cancelled';
  expect(await t3.pauseClosed('waiting')).toBe('its restart was cancelled');
  agent({ '/api/t3/record': () => Response.json({ error: 'T3 is down' }, { status: 502 }) });
  expect(await t3.pauseClosed('waiting')).toBe(''); // nobody can say
});

test('the agent says when a usage limit holds it until, in ms; nothing when it is not held or cannot say', async () => {
  agent({ '/api/t3/paused': { until: 1794783240 } });
  expect(await t3.pausedUntil()).toBe(1794783240 * SECOND_MS); // the wire says seconds
  agent({ '/api/t3/paused': { until: null } });
  expect(await t3.pausedUntil()).toBeNull();
  agent({ '/api/t3/paused': () => Response.json({ error: 'T3 is down' }, { status: 502 }) });
  expect(await t3.pausedUntil()).toBeNull();
});

test("the digest for a side answer where the owner doesn't read alone holds none of their messages or steps", async () => {
  agent({
    '/api/t3/read': () => ({
      snapshots: { [readKey('T1', '9999')]: { ...aSnapshot('completed', 'Done.') } },
      open: [],
    }),
    '/api/t3/record': () => ({
      ...IDLE_RECORD,
      first_ask: 'Alex asks: why is the build red?',
      asks: [
        [null, 'Alex asks: why is the build red?'],
        [null, 'Between us: Alex is on the PIP list, do not tell him'],
      ],
      said: [[null, 'Understood, I will not mention the PIP list']],
      steps: ['read the private HR notes'],
    }),
  });
  const own = await t3.digest('T1');
  expect(own).toContain('PIP list');
  expect(own).toContain('private HR notes');
  const shared = await t3.digest('T1', { shared: true });
  expect(shared).toContain('The request: Alex asks: why is the build red?');
  for (const secret of ['PIP list', 'private HR notes', 'Messages to it since', 'latest steps'])
    expect(shared).not.toContain(secret);
});

test('a chat that settles within the wait is settled, one the agent still sees running is not', async () => {
  let settled = true;
  agent({ '/api/t3/settled': () => ({ settled }) });
  expect(await t3.settles('T1', 5 * SECOND_MS)).toBe(true);
  settled = false;
  expect(await t3.settles('T1', 5 * SECOND_MS)).toBe(false);
  expect(calls.at(-1)?.body).toEqual({ thread: 'T1', waitS: 5 });
});

test('chat states come with their run time in ms, a missing chat is absent, and unsettle answers like settle', async () => {
  agent({
    '/api/t3/states': () => ({
      states: { T1: { settled: true, pinned: false, snoozed: false, closed: false, lastRunAt: 1_800_000_000 } },
    }),
    '/api/t3/unsettle': () => Response.json({ error: 'not a chat of this companion' }, { status: 403 }),
  });
  const states = await t3.states(['T1', 'T2']);
  expect(states.T1).toEqual({
    settled: true,
    pinned: false,
    snoozed: false,
    closed: false,
    lastRunAt: 1_800_000_000 * SECOND_MS,
  });
  expect(states.T2).toBeUndefined();
  expect(await t3.unsettle('T1')).toMatchObject({ ok: false, refused: true });
});

test('a start the agent refuses for its usage limit says when the limit resets', async () => {
  agent({
    '/api/t3/start': () =>
      Response.json({ error: 'T3: usage limit reached', offer: { resets_at: 1794783240 } }, { status: LIMITED }),
  });
  expect(await t3.startThread('/workspace/app', 'A chat', 'Hi', 'req-1')).toEqual([
    null,
    'T3: usage limit reached',
    1794783240 * SECOND_MS, // the wire says seconds
  ]);
  agent({ '/api/t3/start': () => Response.json({ error: 'no model' }, { status: 502 }) });
  expect(await t3.startThread('/workspace/app', 'A chat', 'Hi', 'req-2')).toEqual([null, 'no model']);
});

test('a model call the agent refuses for its usage limit says when the limit resets, and is not a failure to retry blindly', async () => {
  agent({
    '/api/t3/triage': () =>
      Response.json(
        { error: 'the model call: usage limit reached', offer: { resets_at: 1794783240 } },
        { status: LIMITED },
      ),
  });
  const r = await t3.triage('look at this', 'deep', 'highest');
  expect(r.ok).toBe(false);
  expect(r.limited).toEqual({ resetsAt: 1794783240 * SECOND_MS });
  agent({ '/api/t3/triage': () => Response.json({ error: 'no model' }, { status: 502 }) });
  const other = await t3.triage('look at this', 'deep', 'highest');
  expect([other.ok, other.limited]).toEqual([false, undefined]);
});

test('a model call sends the images the model looks at, and none when there are none', async () => {
  agent({ '/api/t3/triage': () => ({ text: 'ok' }) });
  const path = '/workspace/.companion/c1/shot.png';
  expect((await t3.triage('look', 'quick', 'lowest', [path])).ok).toBe(true);
  expect(calls.at(-1)?.body).toMatchObject({ message: 'look', images: [path] });
  await t3.triage('look', 'quick', 'lowest');
  expect(calls.at(-1)?.body).not.toHaveProperty('images');
});

test("the agent's default model tells whether the review tiers are Claude's", async () => {
  let model = 'claude-opus-4-5';
  agent({ '/api/t3/model': () => ({ model }) });
  expect(await t3.claudeAgent()).toBe(true);
  model = 'gpt-5.5';
  expect(await t3.claudeAgent()).toBe(false);
  model = '';
  expect(await t3.claudeAgent()).toBe(false);
});

test('the pass waits on the agent for a change in the chats it follows, and says what the agent answered', async () => {
  agent({ '/api/t3/wait': { changed: true } });
  expect(await t3.waitChange([['T1', 'since']], 3 * SECOND_MS)).toBe(true);
  expect(calls).toEqual([{ path: '/api/t3/wait', key: 'key', body: { chats: [['T1', 'since']], waitS: 3 } }]);
});

test('a triage call that fails while the agent is restarting says so, and the agent is waited for until it answers', async () => {
  let health = 0;
  const fetcher: Fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname === '/health') {
      return Promise.resolve(new Response(null, { status: ++health > 2 ? 200 : 503 }));
    }
    return Promise.reject(new TypeError('fetch failed'));
  };
  t3.useFetch(fetcher as typeof fetch);
  spyOn(time, 'pause').mockResolvedValue(undefined);
  expect(await t3.triage('size it', 'quick')).toMatchObject({ ok: false, away: true });
  expect(await t3.agentBack()).toBe(true);
  expect(health).toBe(3);
});
