// What the hub reads of T3 (hub/tests/test_hub.py T3Reads), on agent lab's own T3 database, which its fake Accounts app
// reads (it has none of its own otherwise).
import { epochMs, type Payload } from '@agentlab/t3/db';
import { requestItems, runningChats, workerRuns } from '@agentlab/t3/db/watch';
import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { addT3, CHECKS, type T3Rows } from '#tests/backend/support/hub/t3db.ts';
import { readSync } from '#tests/support/t3/read.ts';
import {
  ChatsActivityHost,
  ChatsActivityService,
  requestItem,
  type ActivityOf,
  type CancelledOf,
  type Live,
  type WatchOf,
} from '#backend/src/features/chats/index.ts';
import { t3Db, testHub, type TestHub } from '#tests/backend/support/hub/harness.ts';

// thread payloads as T3 writes them: started by the owner, by a tool (a worker), or a subagent of another chat
const PAYLOADS = JSON.parse(
  readFileSync(join(import.meta.dir, '..', '..', 'support', 'hub', 'fixtures', 't3-payloads.json'), 'utf8'),
) as Record<'user' | 'mcp' | 'subagent', Payload>;

// An agent with no chats, as its Accounts app answers
const IDLE = {
  environment: '',
  newest: '',
  chats: [],
  running: 0,
  background: 0,
  waiting: 0,
  done: 0,
  failed: 0,
  recovered: 0,
  paused: [],
  failedChats: [],
};

// T3's time `seconds` ago
function ago(seconds: number): string {
  return new Date(Date.now() - seconds * SECOND_MS).toISOString();
}

// The hub's T3 activity, on the closures that stand for its agents' Accounts apps
const activityOf = (activity: ActivityOf, cancelled: CancelledOf, watch: WatchOf) =>
  Effect.runSync(
    Effect.service(ChatsActivityService).pipe(
      Effect.provide(
        ChatsActivityService.layer.pipe(
          Layer.provide(
            Layer.succeed(ChatsActivityHost, { activityOf: activity, cancelledOf: cancelled, watchOf: watch }),
          ),
        ),
      ),
    ),
  );

let t: TestHub;
let db: string;
beforeEach(() => {
  t = testHub();
  db = t3Db(t, 'lab');
});

const add = (rows: T3Rows): void => {
  addT3(db, rows);
};

// How busy lab is, asked of its Accounts app now
const live = async (): Promise<Live> => {
  await t.hub.t3.fresh('lab');
  return t.hub.t3.live('lab');
};

describe('T3 reads', () => {
  // chat -> [status, ended seconds ago or null] of its one run; each has a worker twin 'w-<chat>' with the same run
  const RUNS: Record<string, [string | null, number | null]> = {
    running: ['running', null],
    queued: ['queued', null],
    waiting: ['waiting', null],
    'cancelled-open': ['cancelled', null],
    'interrupted-open': ['interrupted', null],
    'odd-open': ['some_new_status', null],
    'null-open': [null, null],
    completed: ['completed', 600],
    'completed-old': ['completed', 8 * 3600],
    failed: ['failed', 600],
    'running-ended': ['running', 600],
  };
  const OPEN = new Set(['running', 'queued', 'waiting', 'cancelled-open', 'interrupted-open', 'odd-open', 'null-open']);
  const asked = new Map<string, string>(); // when each chat's run was asked for -> the chat

  beforeEach(() => {
    const rows: Required<T3Rows> = {
      projects: [{ projectId: 'p', title: 'web' }],
      threads: [],
      runs: [],
      messages: [],
      requests: [],
      turnItems: [],
    };
    asked.clear();
    Object.entries(RUNS).forEach(([chat, [status, ended]], n) => {
      const at = ago(9 * 3600 - n);
      asked.set(at, chat);
      const done = ended === null ? null : ago(ended); // one instant for the chat and its worker's twin
      for (const [tid, source] of [
        [chat, PAYLOADS.user],
        [`w-${chat}`, PAYLOADS.mcp],
      ] as const) {
        rows.threads.push({ threadId: tid, projectId: 'p', title: tid, payload: source });
        rows.runs.push({
          runId: `r-${tid}`,
          threadId: tid,
          status,
          requestedAt: at,
          completedAt: done,
        });
      }
    });
    rows.threads.push(
      { threadId: 'sub', projectId: 'p', title: 'sub', payload: PAYLOADS.subagent },
      { threadId: 'gone', projectId: 'p', title: 'gone', deletedAt: ago(50), payload: PAYLOADS.user },
    );
    rows.runs.push(
      { runId: 'r-sub', threadId: 'sub', status: 'running', requestedAt: ago(100) },
      { runId: 'r-gone', threadId: 'gone', status: 'running', requestedAt: ago(100) },
    );
    rows.requests.push(
      { runtimeRequestId: 'q1', threadId: 'running', kind: 'user_input', status: 'pending', payload: {} },
      {
        runtimeRequestId: 'q2',
        threadId: 'queued',
        kind: 'user_input',
        status: 'pending',
        payload: { responseCapability: { type: 'message' } }, // T3 doesn't wait on it; counted all the same
      },
      { runtimeRequestId: 'q3', threadId: 'waiting', kind: 'user_input', status: 'answered', payload: {} },
      { runtimeRequestId: 'q4', threadId: 'gone', kind: 'user_input', status: 'pending', payload: {} },
    );
    add(rows);
  });

  test("T3's times read as epoch ms", () => {
    expect(epochMs('2026-11-15T22:54:00Z')).toBe(1_794_783_240_000);
    expect(epochMs('2026-11-04T11:48:15.816Z')).toBe(1_793_792_895_816);
    expect(epochMs('2026-11-04T11:48:15.816+00:00')).toBe(1_793_792_895_816);
    expect([epochMs(''), epochMs(null)]).toEqual([0, 0]);
  });

  test("a request's items are objects only: a list or a string T3 left there is skipped", () => {
    add({
      turnItems: [
        { turnItemId: 'x1', threadId: 'running', ordinal: 7, type: 'user_input_request', payload: [1, 2] as never },
        { turnItemId: 'x2', threadId: 'running', ordinal: 8, type: 'user_input_request', payload: 'odd' as never },
        { turnItemId: 'x3', threadId: 'running', ordinal: 9, type: 'user_input_request', payload: { requestId: 'q1' } },
      ],
    });
    const items = readSync(db, (d) => requestItems(d, new Set(['running'])));
    expect(items.get('running')).toEqual([{ requestId: 'q1' }]);
    expect(requestItem(items.get('running') ?? [], 'q1')).toEqual({ requestId: 'q1' });
    expect(requestItem(items.get('running') ?? [], 'q2')).toEqual({});
  });

  test('the running chats are named: each with its title, state and start, newest first, no subagent or deleted chat', async () => {
    const { chats } = await live();
    expect(chats.map((c) => c.thread).toSorted()).toEqual(
      ['queued', 'running', 'waiting', 'w-queued', 'w-running', 'w-waiting'].toSorted(),
    );
    const by = new Map(chats.map((c) => [c.thread, c]));
    expect(by.get('running')).toMatchObject({ title: 'running', waiting: true, background: false });
    expect(by.get('waiting')).toMatchObject({ waiting: false, background: false });
    expect(by.get('queued')).toMatchObject({ waiting: true });
    expect(by.get('w-queued')).toMatchObject({ waiting: false, background: true });
    expect(chats.map((c) => c.since)).toEqual(chats.map((c) => c.since).toSorted((a, b) => b - a));
    const askedAt = [...asked].find(([, chat]) => chat === 'waiting')?.[0];
    expect(by.get('waiting')?.since).toBe(epochMs(askedAt));
  });

  test('a chat that only waits on an answer is listed as waiting', async () => {
    add({
      threads: [{ threadId: 'asks', projectId: 'p', title: 'Needs a decision', payload: PAYLOADS.user }],
      runs: [{ runId: 'r-asks', threadId: 'asks', status: 'completed', requestedAt: ago(60), completedAt: ago(30) }],
      requests: [
        {
          runtimeRequestId: 'q9',
          threadId: 'asks',
          kind: 'user_input',
          status: 'pending',
          payload: {},
          createdAt: ago(45),
        },
      ],
    });
    const mine = (await live()).chats.find((c) => c.thread === 'asks');
    expect(mine).toMatchObject({ title: 'Needs a decision', waiting: true });
    expect(Date.now() - (mine?.since ?? 0)).toBeLessThan(MINUTE_MS);
  });

  test("a check chat's request waits on agentlab, not on the owner", async () => {
    add({
      projects: [{ projectId: 'checks', title: 'Watch checks', workspaceRoot: CHECKS }],
      threads: [{ threadId: 'check', projectId: 'checks', title: 'Checks #1', payload: PAYLOADS.mcp }],
      runs: [{ runId: 'r-check', threadId: 'check', status: 'completed', requestedAt: ago(60), completedAt: ago(30) }],
      requests: [
        {
          runtimeRequestId: 'q-check',
          threadId: 'check',
          kind: 'command',
          status: 'pending',
          payload: {},
          createdAt: ago(45),
        },
      ],
    });
    const now = await live();
    expect(now.waiting).toBe(2); // the same two as without it
    expect(now.chats.some((c) => c.thread === 'check')).toBe(false);
  });

  test('live counts', async () => {
    expect({ ...(await live()), chats: [] }).toEqual({
      chats: [],
      running: 3,
      background: 3,
      waiting: 2,
      done: 2,
      failed: 2,
      recovered: 0,
      limited: 0,
      resumesAt: null,
    });
  });

  test('a chat a usage limit stopped is paused, not failed', async () => {
    const resets = '2030-01-01T14:05:00Z';
    add({
      threads: [
        { threadId: 'limit', projectId: 'p', title: 'limit', payload: PAYLOADS.user },
        { threadId: 'limit-sub', projectId: 'p', title: 'limit-sub', payload: PAYLOADS.subagent },
      ],
      runs: [
        { runId: 'r-limit', threadId: 'limit', status: 'failed', requestedAt: ago(900), completedAt: ago(300) },
        { runId: 'r-limit-sub', threadId: 'limit-sub', status: 'failed', requestedAt: ago(900), completedAt: ago(300) },
      ],
      turnItems: ['limit', 'limit-sub'].map((thread, n) => ({
        turnItemId: `e${n}`,
        threadId: thread,
        ordinal: 1,
        type: 'error',
        payload: { runId: `r-${thread}`, failure: { class: 'usage_limit', resetAt: resets, message: 'Usage limit' } },
      })),
    });
    const now = await live();
    expect([now.failed, now.limited, now.resumesAt]).toEqual([2, 1, epochMs(resets)]); // the subagent folds into its lead
  });

  test('the paused list is what the card counts: no subagent, settled chat or cancelled restart', async () => {
    const resets = '2030-01-01T14:05:00Z';
    const chats: Record<string, Payload> = {
      limit: PAYLOADS.user,
      'limit-sub': PAYLOADS.subagent,
      review: PAYLOADS.mcp,
      settled: { ...PAYLOADS.user, settledOverride: 'settled' },
      cancel: PAYLOADS.user,
    };
    add({
      threads: Object.entries(chats).map(([id, payload]) => ({ threadId: id, projectId: 'p', title: id, payload })),
      runs: Object.keys(chats).map((id) => ({
        runId: `r-${id}`,
        threadId: id,
        status: 'failed',
        requestedAt: ago(900),
        completedAt: ago(300),
      })),
      turnItems: Object.keys(chats).map((thread, n) => ({
        turnItemId: `e${n}`,
        threadId: thread,
        ordinal: 1,
        type: 'error',
        payload: { runId: `r-${thread}`, failure: { class: 'usage_limit', resetAt: resets, message: 'Usage limit' } },
      })),
    });
    const threads = (list: { thread: string }[]) => list.map((c) => c.thread).toSorted();
    expect(threads((await t.hub.t3.fresh('lab'))?.paused ?? [])).toEqual(['cancel', 'limit', 'review']);
    t.hub.t3.keepCancelled('lab', ['r-cancel']); // the owner cancelled that one's restart
    const paused = t.hub.t3.paused('lab').toSorted((a, b) => a.thread.localeCompare(b.thread));
    expect(paused.map((c) => [c.thread, c.background])).toEqual([
      ['limit', false],
      ['review', true],
    ]);
    expect(t.hub.t3.live('lab')).toMatchObject({ limited: paused.length, resumesAt: epochMs(resets) });
    t.hub.t3.keepCancelled('lab', ['r-cancel', 'r-limit', 'r-review']);
    expect(t.hub.t3.paused('lab')).toEqual([]);
    expect(t.hub.t3.live('lab')).toMatchObject({ limited: 0, resumesAt: null });
  });

  test('failed chats say why and whether they worked since', async () => {
    add({
      threads: [
        { threadId: 'fixed', projectId: 'p', title: 'fixed', payload: PAYLOADS.user },
        { threadId: 'again', projectId: 'p', title: 'again', payload: PAYLOADS.user },
      ],
      runs: [
        { runId: 'r-fixed', threadId: 'fixed', status: 'failed', requestedAt: ago(900), completedAt: ago(800) },
        { runId: 'r-fixed2', threadId: 'fixed', status: 'completed', requestedAt: ago(700), completedAt: ago(500) },
        { runId: 'r-again', threadId: 'again', status: 'failed', requestedAt: ago(900), completedAt: ago(400) },
        { runId: 'r-again2', threadId: 'again', status: 'running', requestedAt: ago(100) },
      ],
      turnItems: [
        {
          turnItemId: 'e-fixed',
          threadId: 'fixed',
          ordinal: 1,
          type: 'error',
          payload: { runId: 'r-fixed', failure: { class: 'auth', message: 'Your sign-in expired' } },
        },
      ],
    });
    expect(await live()).toMatchObject({ failed: 4, recovered: 1 });
    const chats = t.hub.t3.failed('lab');
    expect(chats.map((c) => [c.thread, c.since, c.background])).toEqual([
      ['again', 'working', false],
      ['failed', 'failed', false],
      ['w-failed', 'failed', true],
      ['fixed', 'recovered', false],
    ]);
    expect(chats.find((c) => c.thread === 'fixed')?.reason).toBe('Your sign-in expired');
    expect(chats.find((c) => c.thread === 'failed')?.reason).toBe('It stopped with an error.');
  });

  test('running chats and worker runs', () => {
    const chats = new Set([...Object.keys(RUNS), ...Object.keys(RUNS).map((c) => `w-${c}`), 'sub', 'gone']);
    const [running, runs] = readSync(db, (d) =>
      Effect.all([runningChats(d, chats), workerRuns(d, new Set(['p']), ago(10 * 3600))]),
    );
    expect(running).toEqual(new Set([...OPEN, ...[...OPEN].map((c) => `w-${c}`), 'sub', 'gone']));
    const going = Object.fromEntries(
      runs.filter((r) => asked.has(r.requestedAt)).map((r) => [asked.get(r.requestedAt) ?? '', r.going]),
    );
    const want = Object.fromEntries(
      Object.keys(RUNS).map((c) => [c, OPEN.has(c) && c !== 'cancelled-open' && c !== 'null-open']),
    );
    expect(going).toEqual(want);
    expect(runs).toHaveLength(Object.keys(RUNS).length + 1); // the workers' runs and the subagent's, not the owner's
  });
});

describe("an agent's T3 through its Accounts app", () => {
  test('its app links come from asking it, answered behind the first look', async () => {
    let asked = 0;
    const files = activityOf(
      (id) => {
        asked += 1;
        if (id !== 'host') return Promise.reject(new Error('down'));
        return Promise.resolve({ ...IDLE, environment: 'env-h', newest: 'chat-1' });
      },
      () => Promise.resolve([]),
      () => Promise.reject(new Error('not asked here')),
    );
    expect(files.newestChatLink('host')).toBe(''); // the web page until it has answered
    await Bun.sleep(0);
    expect(files.newestChatLink('host')).toBe('t3code://threads/env-h/chat-1');
    expect(files.threadLink('host', 'other')).toBe('t3code://threads/env-h/other');
    expect(asked).toBe(1); // kept for LIVE_FRESH
  });

  test('an agent that does not answer leaves the web page', async () => {
    const files = activityOf(
      () => Promise.reject(new Error('down')),
      () => Promise.resolve([]),
      () => Promise.reject(new Error('down')),
    );
    expect(files.newestChatLink('host')).toBe('');
    await Bun.sleep(0);
    expect(files.newestChatLink('host')).toBe('');
  });
});
