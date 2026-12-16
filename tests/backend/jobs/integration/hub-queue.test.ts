// The hub's own queue on a real Valkey (scripts/check.sh ts starts one and sets AGENTLAB_TEST_QUEUE): held approvals
// and their Undo, asks that run out of tries and are tried again or dismissed from the hub, a gone device's push.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { CallError } from '@agentlab/core';
import { add, connection } from '@agentlab/platform/queue';
import type { ConnectionOptions, Job, Worker } from 'bullmq';
import { Effect } from 'effect';
import { createECDH } from 'node:crypto';
import { NotQueued, Refusal } from '#backend/src/core/answer.ts';
import { HOLD_MS, Queues, askJob, holdId, type Senders, workers } from '#backend/src/features/jobs/index.ts';
import { b64, webPushJob, type Subscription } from '#backend/src/features/push/index.ts';
import type { HubAsk } from '#backend/src/features/companions/asks.client.ts';
import { testHub, type TestHub } from '#tests/backend/support/hub/harness.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
// a database of its own on the shared test server, so the hub's fixed queue names meet no other app's jobs
const conn: ConnectionOptions | undefined = socket ? { ...connection(socket), db: 9 } : undefined;

let t: TestHub;
let queues: Queues | undefined;
let running: Worker[] = [];
const given: [string, string, HubAsk][] = [];
let refuse = false; // the companion can't take an ask
let refusal = ''; // the companion takes it and refuses it, saying why (422)

beforeAll(() => {
  if (conn) queues = new Queues(conn);
});

afterAll(async () => {
  for (const w of running) await w.close();
  if (queues) {
    for (const q of queues.all) await q.obliterate({ force: true });
    await queues.close();
  }
});

beforeEach(async () => {
  t = testHub();
  given.length = 0;
  refuse = false;
  refusal = '';
  if (!conn || !queues) return;
  for (const w of running) await w.close();
  for (const q of queues.all) await q.obliterate({ force: true });
  running = workers(conn, senders(answering(201)), { sync: Effect.runSync });
});

// A push service that answers every push with `status`.
function answering(status: number): typeof fetch {
  return (() => Promise.resolve(new Response(null, { status }))) as unknown as typeof fetch;
}

// The hub's queue, there whenever the tests run (they are skipped without a Valkey).
function hubQueues(): Queues {
  if (!queues) throw new Error('no queue');
  return queues;
}

function senders(fetcher: typeof fetch): Senders {
  const askBox = {
    give: (companion: string, id: string, ask: HubAsk): Promise<void> => {
      if (refusal) return Promise.reject(new CallError(422, refusal, '/api/hub/ask'));
      if (refuse) return Promise.reject(new Error('scout is not reachable'));
      given.push([companion, id, ask]);
      return Promise.resolve();
    },
  };
  return { webpush: t.hub.webpush, bark: t.hub.bark, push: t.hub.push, askBox, fetch: fetcher };
}

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() > end) return value;
    await Bun.sleep(50);
  }
}

async function stateOf(job: Job | undefined): Promise<string> {
  return job ? await job.getState() : 'gone';
}

// add answers null only for a job id a person cancelled, which these tests never use
function added(job: Job | null): Job {
  if (!job) throw new Error('the job was not added');
  return job;
}

describe.skipIf(!conn)('the hub queue', () => {
  test(
    'an approval is held, Undo takes it back, and a kept one reaches the companion after the hold',
    async () => {
      const queues = hubQueues();
      await queues.hold('scout', 'd1');
      const held = await queues.asks.getJob(holdId('scout', 'd1'));
      expect(await stateOf(held)).toBe('delayed');
      expect(await queues.unhold('scout', 'd1')).toBe(true);
      expect(await queues.unhold('scout', 'd1')).toBe(false); // nothing left to take back
      expect(await stateOf(await queues.asks.getJob(holdId('scout', 'd1')))).toBe('gone');

      // a second answer to the same decision replaces the first: one job, one delivery
      await queues.hold('scout', 'd2');
      await queues.hold('scout', 'd2');
      expect((await queues.asks.getJobs(['delayed'])).length).toBe(1);
      await until(
        () => Promise.resolve(given.length),
        (n) => n > 0,
        HOLD_MS + 10_000,
      );
      expect(given).toEqual([['scout', holdId('scout', 'd2'), { type: 'decide', decision: 'd2', approve: true }]]);
      expect(await queues.unhold('scout', 'd2')).toBe(false); // too late: it went
    },
    HOLD_MS + 20_000,
  );

  test('an ask that runs out of tries is failed with its reason, and its owner tries it again or dismisses it', async () => {
    const queues = hubQueues();
    refuse = true;
    const ask: HubAsk = { type: 'pulls' };
    const job = added(await add(queues.asks, askJob, { companion: 'scout', ask }, { attempts: 1 }));
    await until(
      () => stateOf(job),
      (s) => s === 'failed',
    );
    const [view, ...more] = await queues.failedAsks('scout');
    expect(more).toEqual([]);
    expect(view?.title).toBe('A pull request refresh to scout');
    expect(view?.failedReason).toBe('scout is not reachable');
    expect(await queues.failedAsks('helper')).toEqual([]); // another companion's list never has it

    // only the companion it was for, and only a failed job
    expect(await queues.againAsk('helper', job.id ?? '', 'retry')).toBe(false);
    expect(await queues.againAsk('scout', 'no-such-job', 'retry')).toBe(false);

    refuse = false;
    expect(await queues.againAsk('scout', job.id ?? '', 'retry')).toBe(true);
    await until(
      () => stateOf(job),
      (s) => s === 'completed',
    );
    expect(given.map(([c, , a]) => [c, a])).toEqual([['scout', ask]]);
    expect(await queues.againAsk('scout', job.id ?? '', 'retry')).toBe(false); // it isn't failed any more

    refuse = true;
    const other = added(await add(queues.asks, askJob, { companion: 'scout', ask }, { attempts: 1 }));
    await until(
      () => stateOf(other),
      (s) => s === 'failed',
    );
    expect(await queues.againAsk('scout', other.id ?? '', 'dismiss')).toBe(true);
    expect(await stateOf(await queues.asks.getJob(other.id ?? ''))).toBe('gone');
  });

  test('a stop the companion cannot take is retried every few seconds until it can, and the tap hears it did not go', async () => {
    const queues = hubQueues();
    refuse = true;
    expect(await queues.stop('scout', 'busy')).toBe(false);
    refuse = false;
    await until(
      () => Promise.resolve(given.length),
      (n) => n > 0,
    );
    expect(given.map(([c, , a]) => [c, a])).toEqual([['scout', { type: 'stop', task: 'busy' }]]);
    expect(await queues.stop('scout', 'busy2')).toBe(true); // taken at once: the tap hears so
  }, 30_000);

  test('an ask the companion refuses reaches the tap as its reason and is not tried again; one it cannot take is queued', async () => {
    const queues = hubQueues();
    refusal = 'That case has no copy in your DM.';
    const taken = await queues.ask('scout', { type: 'remirror', task: 'errand' }).catch((e: unknown) => e);
    expect(taken).toBeInstanceOf(Refusal);
    expect((taken as Error).message).toBe('That case has no copy in your DM.'); // the companion's own words, nothing added
    expect(await queues.asks.getJobs(['failed'])).toEqual([]); // the tap has the reason: no failed job is left to dismiss
    expect(given).toEqual([]);
    const stopped = await queues.stop('scout', 'busy').catch((e: unknown) => e);
    expect((stopped as Error).message).toBe('That case has no copy in your DM.');
    refusal = '';
    refuse = true; // not reachable is no refusal: the ask stays queued and the tap returns
    await queues.ask('scout', { type: 'pulls' });
    expect((await queues.asks.getJobs(['delayed', 'waiting', 'active'])).length).toBe(1);
  }, 30_000);

  test('an ask, a stop or a held approval the queue cannot take at all is not queued, and says so', async () => {
    if (!conn) throw new Error('no queue');
    const dead = new Queues(conn);
    await dead.close();
    const ask = await dead.ask('scout', { type: 'pulls' }).catch((e: unknown) => e);
    const stop = await dead.stop('scout', 'busy').catch((e: unknown) => e);
    const hold = await dead.hold('scout', 'd1').catch((e: unknown) => e);
    for (const error of [ask, stop, hold]) expect(error).toBeInstanceOf(NotQueued);
  });

  test('a push to a device the service calls gone fails at once, without retries, and forgets the device', async () => {
    const queues = hubQueues();
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const sub = {
      endpoint: 'https://push.example.com/send/gone',
      keys: { p256dh: b64(ecdh.getPublicKey()), auth: b64(Buffer.from('0123456789abcdef')) },
    } as Subscription;
    Effect.runSync(t.hub.push.subscribe('admin@example.com', sub));
    for (const w of running) await w.close();
    running = workers(conn as ConnectionOptions, senders(answering(410)), { sync: Effect.runSync });
    const job = added(
      await add(queues.push, webPushJob, {
        person: 'admin@example.com',
        endpoint: sub.endpoint,
        case: 'c1',
        message: { title: 'x' },
      }),
    );
    await until(
      () => stateOf(job),
      (s) => s === 'failed',
    );
    const failed = await queues.push.getJob(job.id ?? '');
    expect(failed?.attemptsMade).toBe(1);
    expect(failed?.failedReason).toContain('gone (410)');
    expect(t.hub.push.subscriptions('admin@example.com')).toEqual([]);
  });

  test('data the job does not take fails at once with the reason', async () => {
    const queues = hubQueues();
    const job = await queues.push.add('bark', { person: 'admin@example.com' });
    await until(
      () => stateOf(job),
      (s) => s === 'failed',
    );
    const failed = await queues.push.getJob(job.id ?? '');
    expect(failed?.attemptsMade).toBe(1);
    expect(failed?.failedReason).toBeTruthy();
  });
});
