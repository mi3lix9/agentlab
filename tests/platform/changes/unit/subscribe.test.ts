import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { CHANGES_PATH, CHANGES_STREAM_PATH, type ChangeEvent } from '@agentlab/core/changes';
import { useContracts } from '#packages/platform/src/rpc/fastify.ts';
import { Effect, Fiber, Schedule } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import { initLogger } from 'evlog';
import { clearMemoryLogs, createMemoryDrain, readMemoryLogs } from 'evlog/memory';
import { openFeed, record, watch, type FeedApi } from '#packages/platform/src/changes/table.ts';
import { follow, frames } from '#packages/platform/src/changes/subscribe.ts';
import { serveFeed } from '#packages/platform/src/changes/serve.ts';

interface Served {
  db: Database;
  feed: FeedApi;
  app: FastifyInstance;
  base: string;
}

const opened: Served[] = [];
const fibers: Fiber.Fiber<unknown, unknown>[] = [];
afterEach(async () => {
  for (const fiber of fibers.splice(0)) await Effect.runPromise(Fiber.interrupt(fiber));
  for (const s of opened.splice(0)) {
    await s.app.close();
    s.feed.close();
    s.db.close();
  }
});

async function served(allowed = true): Promise<Served> {
  const db = new Database(':memory:', { strict: true });
  db.run(
    'create table changes (seq integer primary key autoincrement, topic text not null, id text not null, at_ms integer not null)',
  );
  db.run('create table boards (id text primary key, name text not null)');
  watch(db, [{ table: 'boards', topic: 'board', id: (row) => `${row}.id` }]);
  const feed = openFeed(db);
  const app = Fastify({ logger: false, forceCloseConnections: true });
  useContracts(app);
  serveFeed(app, feed, () => allowed, 20);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const s = { db, feed, app, base: `http://127.0.0.1:${port}` };
  opened.push(s);
  return s;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(10);
  expect(check()).toBe(true);
}

// The frames a stream sends within `ms`.
async function streamed(url: string, headers: Record<string, string>, ms = 150): Promise<string> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(ms) });
  let text = '';
  try {
    for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) text += new TextDecoder().decode(chunk);
  } catch {
    // the timeout ends the read
  }
  return text;
}

describe('serving a feed', () => {
  test('what changed after a seq, with the seq as its ETag', async () => {
    const s = await served();
    s.db.run("insert into boards (id, name) values ('b1', 'Eng')");
    const first = await fetch(`${s.base}${CHANGES_PATH}?after=0`);
    expect([first.status, first.headers.get('etag')]).toEqual([200, '"1"']);
    expect(await first.json()).toEqual({ seq: 1, items: [{ topic: 'board', id: 'b1' }], reset: false });
    const same = await fetch(`${s.base}${CHANGES_PATH}?after=0`, { headers: { 'if-none-match': '"1"' } });
    expect(same.status).toBe(304);
  });

  test('only its own readers may read it', async () => {
    const s = await served(false);
    expect((await fetch(`${s.base}${CHANGES_PATH}?after=0`)).status).toBe(403);
    expect((await fetch(`${s.base}${CHANGES_STREAM_PATH}`)).status).toBe(403);
  });

  test('a stream resumes after the last id it sent, and one with no seq starts with a reset', async () => {
    const s = await served();
    record(s.db, 'issue', 'i1');
    record(s.db, 'issue', 'i2');
    const resumed = frames(await streamed(`${s.base}${CHANGES_STREAM_PATH}`, { 'last-event-id': '1' })).frames;
    expect(resumed.map((f) => [f.event, f.id])).toEqual([['change', '2']]);
    const fresh = await streamed(`${s.base}${CHANGES_STREAM_PATH}`, {});
    expect(frames(fresh).frames.map((f) => [f.event, f.id])).toEqual([['reset', '2']]);
    expect(fresh).toContain(': quiet'); // a quiet stream says so now and then
  });
});

describe('following a feed', () => {
  test('changes arrive as they commit; a drop is told, and the stream resumes where it was', async () => {
    const s = await served();
    const got: ChangeEvent[] = [];
    const told: string[] = [];
    const fiber = Effect.runFork(
      follow(
        s.base,
        {
          change: (e) => got.push(e),
          reset: (seq) => told.push(`reset ${seq}`),
          down: () => told.push('down'),
        },
        { retry: Schedule.spaced('20 millis'), again: Schedule.spaced('20 millis') },
      ),
    );
    fibers.push(fiber);
    await until(() => told.includes('reset 0'));
    s.db.run("insert into boards (id, name) values ('b1', 'Eng')");
    await until(() => got.length === 1);
    expect(got[0]).toMatchObject({ seq: 1, topic: 'board', id: 'b1' });
    // the service goes away and comes back with what changed meanwhile
    const port = Number(new URL(s.base).port);
    await s.app.close();
    await until(() => told.includes('down'));
    s.db.run("insert into boards (id, name) values ('b2', 'Ops')");
    const again = Fastify({ logger: false, forceCloseConnections: true });
    useContracts(again);
    serveFeed(again, s.feed, () => true, 20);
    await again.listen({ host: '127.0.0.1', port });
    s.app = again;
    await until(() => got.length === 2);
    expect(got.map((e) => e.id)).toEqual(['b1', 'b2']);
    expect(told.filter((t) => t.startsWith('reset'))).toEqual(['reset 0']); // resumed, not started over
  });
});

describe('logging a restart of the service', () => {
  const STORE = 'changes-follow-test';
  beforeAll(() => {
    initLogger({ env: { service: 'hub' }, silent: true, drain: createMemoryDrain({ store: STORE }) });
  });
  afterAll(() => {
    initLogger({ env: { service: 'hub' } });
  });
  beforeEach(() => {
    clearMemoryLogs(STORE);
  });

  // the events of one test's upstream: another test's stream ends, and says so, after its own test did
  const events = (upstream: string) =>
    readMemoryLogs({ store: STORE }).filter(
      (e) => e['action'] === 'changes.follow' && (e['changes'] as { upstream: string }).upstream === upstream,
    );
  const listener: Parameters<typeof follow>[1] = {
    change: () => undefined,
    reset: () => undefined,
    down: () => undefined,
  };

  // refuses `refusals` times (as a restarting service does), then answers with a quiet stream
  function restarting(refusals: number): typeof fetch {
    let calls = 0;
    return ((_url, init) => {
      if (++calls <= refusals) return Promise.reject(new TypeError('connect ECONNREFUSED 127.0.0.1:1'));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: reset\nid: 0\ndata: {}\n\n'));
          init?.signal?.addEventListener('abort', () => {
            controller.close();
          });
        },
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    }) as typeof fetch;
  }

  test('a restart is one warn with how long it took, and never an error', async () => {
    const fiber = Effect.runFork(
      follow('http://restarts.test', listener, {
        fetch: restarting(3),
        retry: Schedule.spaced('10 millis'),
        again: Schedule.spaced('1 hour'),
      }),
    );
    fibers.push(fiber);
    await until(() => events('http://restarts.test').some((e) => e['level'] === 'warn'));
    const logged = events('http://restarts.test');
    expect(logged.map((e) => e['level'])).toEqual(['warn']);
    const recovered = (logged.at(0)?.['changes'] as { recovered: { ms: number; attempts: number } } | undefined)
      ?.recovered;
    expect(recovered?.attempts).toBe(3);
    expect(recovered?.ms).toBeGreaterThanOrEqual(20);
  });

  test('an upstream that stays unreachable past the retries is one error', async () => {
    const fiber = Effect.runFork(
      follow('http://down.test', listener, {
        fetch: restarting(Infinity),
        retry: Schedule.max([Schedule.spaced('5 millis'), Schedule.recurs(2)]),
        again: Schedule.spaced('1 hour'),
      }),
    );
    fibers.push(fiber);
    await until(() => events('http://down.test').length > 0);
    const logged = events('http://down.test');
    expect(logged.map((e) => e['level'])).toEqual(['error']);
    expect((logged.at(0)?.['changes'] as { outage: { attempts: number } } | undefined)?.outage.attempts).toBe(3);
  });
});
