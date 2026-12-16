// The phone pings (hub/tests/test_hub.py Pings): the loop that reads each agent's T3 database, on agent lab's own T3
// database, which its fake Accounts app reads (it has none of its own otherwise), and on the host agent's Accounts app.
import { runtime } from '@agentlab/core/runtime';
import type { Payload } from '@agentlab/t3/db';
import { watch } from '@agentlab/t3/db/watch';
import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { agentIds, ownerOf } from '@agentlab/platform/cluster';
import { addT3, CHECKS, type T3Rows } from '#tests/backend/support/hub/t3db.ts';
import { readSync } from '#tests/support/t3/read.ts';
import {
  ChatsActivityHost,
  ChatsActivityService,
  type ActivityOf,
  type CancelledOf,
  type T3ActivityApi,
  type WatchOf,
} from '#backend/src/features/chats/index.ts';
import { PushWatcherService, type Ping, type WatcherApi } from '#backend/src/features/push/index.ts';
import { editCluster, t3Db, testHub, type TestHub } from '#tests/backend/support/hub/harness.ts';

// thread payloads as T3 writes them: started by the owner, by a tool (a worker), or a subagent of another chat
const PAYLOADS = JSON.parse(
  readFileSync(join(import.meta.dir, '..', '..', 'support', 'hub', 'fixtures', 't3-payloads.json'), 'utf8'),
) as Record<'user' | 'mcp' | 'subagent', Payload>;

// T3's time `seconds` ago
function ago(seconds: number): string {
  return new Date(Date.now() - seconds * 1000).toISOString();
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

// The watcher over the hub's own settings and record of what was sent
const watcherOf = (t3: T3ActivityApi, owner: (agent: string) => string, deliver: (p: Ping) => Promise<unknown>) =>
  Effect.runSync(
    Effect.service(PushWatcherService).pipe(
      Effect.provide(PushWatcherService.layer({ t3, owner, deliver }).pipe(Layer.provide(t.hub.pushLayer))),
    ),
  );

describe('pings', () => {
  let sent: Ping[];
  let watcher: WatcherApi;
  beforeEach(() => {
    sent = [];
    t.hub.push.update('sara@example.com', { device_key: 'sarakey' }); // lab's owner linked her iPhone
    watcher = watcherOf(
      t.hub.t3,
      () => 'sara@example.com',
      (p) => {
        sent.push(p);
        return Promise.resolve();
      },
    );
    add({});
  });

  test("pings go to the agent's owner only, and nowhere without a linked phone", async () => {
    await Effect.runPromise(watcher.check('lab'));
    add({
      projects: [{ projectId: 'p', title: 'web' }],
      threads: [{ threadId: 't', projectId: 'p', title: 't', payload: PAYLOADS.user }],
      runs: [{ runId: 'r', threadId: 't', status: 'completed', requestedAt: ago(1200), completedAt: ago(600) }],
    });
    await Effect.runPromise(watcher.check('lab'));
    expect(sent.map((p) => p.person)).toEqual(['sara@example.com']); // hers, nobody else's
    sent.length = 0;
    t.hub.push.update('sara@example.com', { device_key: '' });
    await Effect.runPromise(watcher.check('lab'));
    add({ runs: [{ runId: 'r2', threadId: 't', status: 'completed', requestedAt: ago(900), completedAt: ago(1) }] });
    await Effect.runPromise(watcher.check('lab'));
    expect(sent).toEqual([]); // no phone linked: nothing sent
  });

  test('finished chats and new requests ping once', async () => {
    const question = { requestId: 'q1', questions: [{ question: 'Which region?', options: [{ label: 'eu' }] }] };
    await Effect.runPromise(watcher.check('lab')); // starts from now: no backlog
    add({
      projects: [{ projectId: 'p', title: 'web' }],
      threads: [
        { threadId: 'asks', projectId: 'p', title: 'asks', payload: PAYLOADS.user },
        { threadId: 'done', projectId: 'p', title: 'done', payload: PAYLOADS.user },
        { threadId: 'worker', projectId: 'p', title: 'worker', payload: PAYLOADS.mcp },
      ],
      runs: [
        { runId: 'r1', threadId: 'asks', status: 'completed', requestedAt: ago(120), completedAt: ago(5) },
        { runId: 'r2', threadId: 'done', status: 'completed', requestedAt: ago(1200), completedAt: ago(600) },
        { runId: 'r3', threadId: 'worker', status: 'completed', requestedAt: ago(1100), completedAt: ago(700) },
      ],
      messages: [
        {
          messageId: 'm1',
          threadId: 'asks',
          runId: 'r1',
          role: 'assistant',
          createdAt: ago(5),
          payload: { text: 'Ship it?' },
        },
        {
          messageId: 'm2',
          threadId: 'done',
          runId: 'r2',
          role: 'assistant',
          createdAt: ago(600),
          payload: { text: 'Done.' },
        },
      ],
      requests: [
        {
          runtimeRequestId: 'q1',
          threadId: 'asks',
          kind: 'user_input',
          status: 'pending',
          createdAt: ago(1),
          payload: {},
        },
      ],
      turnItems: [{ turnItemId: 'i1', threadId: 'asks', ordinal: 1, type: 'user_input_request', payload: question }],
    });
    await Effect.runPromise(watcher.check('lab'));
    await Effect.runPromise(watcher.check('lab')); // nothing new since
    expect(sent.map((p) => [p.kind, p.body])).toEqual([
      ['reply', 'Ship it?'],
      ['done', 'Done.'],
      ['question', 'Which region?\n1️⃣ eu'],
    ]);
  });

  test("the check chats agentlab answers itself never ping, while the owner's own approvals still do", async () => {
    const ask = (id: string, thread: string) => ({
      runtimeRequestId: id,
      threadId: thread,
      kind: 'command',
      status: 'pending',
      createdAt: ago(1),
      payload: {},
    });
    await Effect.runPromise(watcher.check('lab')); // starts from now: no backlog
    add({
      projects: [
        { projectId: 'checks', title: 'My renamed checks', workspaceRoot: CHECKS },
        { projectId: 'p', title: 'Watch checks', workspaceRoot: '/work/web' }, // the title alone proves nothing
      ],
      threads: [
        { threadId: 'check', projectId: 'checks', title: 'Checks #1', payload: PAYLOADS.mcp },
        { threadId: 'mine', projectId: 'p', title: 'mine', payload: PAYLOADS.user },
      ],
      runs: [
        { runId: 'r1', threadId: 'check', status: 'failed', requestedAt: ago(30), completedAt: ago(10) },
        { runId: 'r2', threadId: 'mine', status: 'failed', requestedAt: ago(30), completedAt: ago(10) },
      ],
      requests: [ask('q1', 'check'), ask('q2', 'mine')],
    });
    await Effect.runPromise(watcher.check('lab'));
    expect(sent.map((p) => [p.kind, p.subtitle])).toEqual([
      ['failed', 'mine'],
      ['approval', 'mine'],
    ]);
  });

  test('a usage-limit stop is a pause, not a failure, and sends nothing', async () => {
    const pool = 'API Error: ... all 2 accounts are at their quota or rate limit. Quota resets in 2h 37m.';
    const limit = { failure: { class: 'usage_limit', message: 'Claude API rate limit reached.', resetAt: null } };
    await Effect.runPromise(watcher.check('lab'));
    add({
      projects: [{ projectId: 'p', title: 'web' }],
      threads: [
        { threadId: 'paused', projectId: 'p', title: 'paused', payload: PAYLOADS.user },
        { threadId: 'broke', projectId: 'p', title: 'broke', payload: PAYLOADS.user },
      ],
      runs: [
        { runId: 'r1', threadId: 'paused', status: 'failed', requestedAt: ago(20), completedAt: ago(10) },
        { runId: 'r2', threadId: 'broke', status: 'failed', requestedAt: ago(20), completedAt: ago(10) },
      ],
      messages: [
        {
          messageId: 'm1',
          threadId: 'paused',
          runId: 'r1',
          role: 'assistant',
          createdAt: ago(10),
          payload: { text: pool },
        },
      ],
      turnItems: [
        { turnItemId: 'e1', threadId: 'paused', ordinal: 1, type: 'error', payload: { runId: 'r1', ...limit } },
        {
          turnItemId: 'e2',
          threadId: 'broke',
          ordinal: 1,
          type: 'error',
          payload: { runId: 'r2', failure: { class: 'provider_error', message: 'boom' } },
        },
      ],
    });
    await Effect.runPromise(watcher.check('lab'));
    expect(sent.map((p) => p.title)).toEqual(['❌ Failed · lab']); // only the real failure
    expect(watcher.jobs.get('lab')?.size ?? 0).toBe(0);
  });
});

describe("an agent's T3 through its Accounts app", () => {
  const HOST = { id: 'host', owner: 'admin@example.com', upstream: 'http://10.207.0.1', publish: { t3: 7181 } };

  test("a round asks the host agent's Accounts app and pings its owner, the first admin, linked to the chat", async () => {
    editCluster(t, (conf) => {
      conf['host_agent'] = { ...HOST, host: true };
    });
    t.hub.push.update('admin@example.com', { device_key: 'adminkey' });
    const host = t3Db(t, 'on-the-host');
    t.up.t3['host'] = { db: host, environment: 'env-h' };
    const sent: Ping[] = [];
    const watcher = watcherOf(
      t.hub.t3,
      (id) => ownerOf(t.hub.cluster(), id),
      (p) => {
        sent.push(p);
        return Promise.resolve();
      },
    );
    addT3(host, {});
    expect(agentIds(t.hub.cluster())).toContain('host');
    await Effect.runPromise(watcher.round(agentIds(t.hub.cluster())));
    expect(watcher.status.get('host')).toBe('watching'); // started from now
    for (let i = 0; i < 100 && !t.hub.t3.environment('host'); i++) await Bun.sleep(5); // its ids, asked behind it
    addT3(host, {
      projects: [{ projectId: 'p', title: 'agentlab' }],
      threads: [
        { threadId: 'mine', projectId: 'p', title: 'fix pings', payload: PAYLOADS.user },
        { threadId: 'check', projectId: 'p', title: 'checks', payload: PAYLOADS.mcp },
      ],
      runs: [
        { runId: 'r1', threadId: 'mine', status: 'failed', requestedAt: ago(30), completedAt: ago(10) },
        { runId: 'r2', threadId: 'check', status: 'failed', requestedAt: ago(30), completedAt: ago(10) },
      ],
    });
    await Effect.runPromise(watcher.round(agentIds(t.hub.cluster())));
    expect(watcher.status.get('host')).toBe('watching');
    // the owner's chat alone: its worker chat (a check) is filtered as an agent's are
    expect(sent.map((p) => [p.person, p.title, p.url])).toEqual([
      ['admin@example.com', '❌ Failed · host', 't3code://threads/env-h/mine'],
    ]);
  });

  test('an Accounts app that does not answer fails the poll, and the next poll asks again', async () => {
    let up = false;
    const host = t3Db(t, 'on-the-host');
    const files = activityOf(
      () => Promise.reject(new Error('not asked here')),
      () => Promise.resolve([]),
      (_id, ask) => {
        if (!up) return Promise.reject(new Error('host is not reachable right now'));
        return Promise.resolve(runtime.watch.output.parse(readSync(host, (db) => watch(db, ask, CHECKS))));
      },
    );
    addT3(host, {});
    const watcher = watcherOf(
      files,
      () => 'admin@example.com',
      () => Promise.resolve(),
    );
    await Effect.runPromise(watcher.round(['host']));
    expect(watcher.status.get('host')).toBe('Error: host is not reachable right now');
    up = true;
    await Effect.runPromise(watcher.round(['host']));
    expect(watcher.status.get('host')).toBe('watching');
  });
});
