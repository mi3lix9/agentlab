// The service's queue on a real Valkey (scripts/check.sh ts starts one and sets AGENTLAB_TEST_QUEUE; its own database
// number here, so other suites' 'docket' queues never meet this one): a call to an agent that is not reachable keeps
// retrying with that reason and goes the moment its link is live, an agent's refusal fails it at once, a merge's yes
// waits its Undo window, Linear pushes collapse, and failed jobs are counted, retried and dismissed.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { CallError } from '@agentlab/core';
import { logger } from '@agentlab/platform/log';
import { cancelledJob, connection, obliterateAll } from '@agentlab/platform/queue';
import type { ConnectionOptions, Queue } from 'bullmq';
import { Effect, Exit, Scope } from 'effect';
import { Database } from '#backend/src/core/database.ts';
import type { DocketJobsApi } from '#backend/src/core/docket-jobs.ts';
import { DocketQueue, type DocketQueueApi, type Workers } from '#backend/src/core/docket-queue.ts';
import { Log } from '#backend/src/core/log.ts';
import type { DispatchData } from '#backend/src/core/utils/docket-jobs.ts';
import { openDb } from '#tests/backend/support/docket/database.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];

// The queue's jobs with every call run to a promise.
type Jobs = {
  [K in keyof DocketJobsApi]: (
    ...args: Parameters<DocketJobsApi[K]>
  ) => Promise<Effect.Success<ReturnType<DocketJobsApi[K]>>>;
};
const promised = (api: DocketJobsApi): Jobs =>
  new Proxy(api, {
    get:
      (target, name: keyof DocketJobsApi) =>
      (...args: never[]) =>
        Effect.runPromise((target[name] as (...a: never[]) => Effect.Effect<unknown, unknown>)(...args)),
  }) as unknown as Jobs;

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() > end) return value;
    await Bun.sleep(50);
  }
}

const idOf = (d: DispatchData): string => ('runId' in d.input ? d.input.runId : d.input.mentionId);

const stop = (runId: string, agent = 'omar'): DispatchData => ({
  call: 'stopRun',
  agent,
  issue: `issue-${runId}`,
  input: { runId, by: 'person:omar@example.com' },
});

describe.skipIf(!socket)('on a real queue', () => {
  let conn: ConnectionOptions;
  let docket: DocketQueueApi;
  let queue: Queue;
  let jobs: Jobs;
  let suite: Scope.Closeable; // the queue lives as long as the suite
  let workerScope: Scope.Closeable; // each test's worker lives as long as the test
  const reachable = new Set<string>();
  const refusing = new Set<string>();
  const called: DispatchData[] = [];
  const merged: string[] = [];
  const pushed: string[] = [];
  const gaveUp: [string, string][] = [];
  const missed: string[] = [];
  const imported: boolean[] = [];
  const resyncs: string[] = [];
  const stuckLooks: string[] = [];
  let release = (): void => undefined;
  let repairing = Promise.resolve();
  let pushing = Promise.resolve(); // a push runs until this settles

  beforeAll(async () => {
    conn = { ...connection(socket), db: 9 };
    suite = await Effect.runPromise(Scope.make());
    docket = await Effect.runPromise(
      DocketQueue.make(conn).pipe(
        Effect.provideService(Log, logger('docket-test')),
        Effect.provideService(Database, openDb('')),
        Effect.provideService(Scope.Scope, suite),
      ),
    );
    queue = docket.queue;
    jobs = promised(docket.jobs);
  });

  // each test starts on an empty queue, a worker of its own and nothing recorded
  beforeEach(async () => {
    for (const seen of [reachable, refusing]) seen.clear();
    for (const list of [called, merged, pushed, gaveUp, missed, imported, resyncs, stuckLooks]) list.length = 0;
    repairing = new Promise<void>((done) => (release = done)); // a repair runs until the test ends
    pushing = Promise.resolve();
    await obliterateAll(queue);
    workerScope = await Effect.runPromise(Scope.make());
    const handlers: Workers = {
      call: (d) => {
        if (refusing.has(d.agent)) return Promise.reject(new CallError(404, `No run ${idOf(d)}.`, ''));
        if (!reachable.has(d.agent)) return Promise.reject(new CallError(0, `${d.agent} is not reachable`, ''));
        called.push(d);
        return Promise.resolve();
      },
      unreached: (d, reason) => {
        gaveUp.push([idOf(d), reason]);
        return Promise.resolve();
      },
      missed: (d) => {
        missed.push(idOf(d));
        return Promise.resolve();
      },
      mergeOk: (runId) => {
        merged.push(runId);
        return Promise.resolve();
      },
      notify: () => Promise.resolve(),
      linearSync: () => Promise.resolve(),
      linearPush: (_board, issue) => {
        pushed.push(issue);
        return pushing;
      },
      linearImport: async (_board, last, progress) => {
        imported.push(last);
        await progress(0, 2);
        await progress(2, 2);
      },
      linearRepair: () => repairing,
      linearResync: (board) => {
        resyncs.push(board);
        return Promise.resolve();
      },
      runStuck: (runId) => {
        stuckLooks.push(runId);
        return Promise.resolve();
      },
    };
    await Effect.runPromise(docket.work(handlers).pipe(Effect.provideService(Scope.Scope, workerScope)));
  });

  afterEach(async () => {
    release();
    await Effect.runPromise(Scope.close(workerScope, Exit.void));
    await obliterateAll(queue);
  });

  afterAll(async () => {
    await Effect.runPromise(Scope.close(suite, Exit.void));
  });

  test('the Effect jobs the features use queue, read, retry and dismiss on the same queue', async () => {
    const effects = docket.jobs;
    refusing.add('sara');
    await Effect.runPromise(effects.dispatch(stop('e1', 'sara')));
    await until(
      async () => (await jobs.find('stop-e1'))?.view.state,
      (s) => s === 'failed',
    );
    expect((await Effect.runPromise(effects.find('stop-e1')))?.issue).toBe('issue-e1');
    expect((await Effect.runPromise(effects.ofIssue('issue-e1'))).map((v) => v.id)).toEqual(['stop-e1']);
    expect((await Effect.runPromise(effects.failedFor(['sara']))).map((j) => j.view.id)).toEqual(['stop-e1']);
    expect(await Effect.runPromise(effects.dismiss('stop-e1'))).toBe(true);
    expect(await Effect.runPromise(effects.find('stop-e1'))).toBeUndefined();
  });

  test('a call to an agent that is not reachable retries with that reason, and goes once its link is live', async () => {
    await jobs.dispatch(stop('r1'));
    await jobs.dispatch(stop('r1')); // the same call queued again is one job
    const retrying = await until(
      async () => (await jobs.find('stop-r1'))?.view,
      (v) => v?.state === 'retrying',
    );
    expect(retrying).toMatchObject({ state: 'retrying', attempt: 1, failedReason: 'omar isn’t reachable right now' });
    expect((await jobs.ofIssue('issue-r1')).map((v) => v.id)).toEqual(['stop-r1']);
    reachable.add('omar');
    await Effect.runPromise(docket.promote('omar'));
    await until(
      async () => (await jobs.find('stop-r1'))?.view.state,
      (s) => s === 'completed',
    );
    expect(called.map(idOf)).toEqual(['r1']);
    expect(gaveUp).toEqual([]); // a try that fails with more to come shows nothing on its issue
    expect(missed[0]).toBe('r1'); // but its run can say it waits for its agent
  });

  test('a start tried again after it went through is a new job', async () => {
    const start: DispatchData = {
      call: 'startRun',
      agent: 'omar',
      issue: 'issue-r2',
      input: {
        runId: 'r2',
        issue: {
          identifier: 'ENG-1',
          title: 'T',
          body: '',
          url: '',
          board: { id: 'b1', key: 'ENG', name: 'Eng' },
          labels: [],
          priority: 0,
        },
        hints: { comments: [], links: [] },
        settings: { plans: 'risky', merge: 'ask', rounds: 1 },
        resume: false,
        earlier: [],
      },
    };
    reachable.add('omar');
    await jobs.dispatch(start);
    await until(
      async () => (await jobs.find('start-r2'))?.view.state,
      (s) => s === 'completed',
    );
    await jobs.dispatch(start); // the owner's Try again
    await until(
      () => Promise.resolve(called.length),
      (n) => n === 2,
    );
    expect(called.map(idOf)).toEqual(['r2', 'r2']);
  });

  test('a refusal no retry changes fails at once, is counted for its agent, retried and dismissed', async () => {
    refusing.add('sara');
    await jobs.dispatch(stop('r2', 'sara'));
    const failed = await until(
      async () => (await jobs.find('stop-r2'))?.view,
      (v) => v?.state === 'failed',
    );
    expect(failed).toMatchObject({ state: 'failed', attempt: 1, failedReason: 'sara turned it down: No run r2.' });
    expect(gaveUp).toEqual([['r2', 'sara turned it down: No run r2.']]); // its last try: the issue shows it
    expect((await jobs.failedFor(['sara'])).map((j) => [j.view.id, j.issue])).toEqual([['stop-r2', 'issue-r2']]);
    expect(await jobs.failedFor(['omar'])).toEqual([]);
    expect((await jobs.list('failed')).map((j) => [j.view.id, j.agent, j.issue])).toEqual([
      ['stop-r2', 'sara', 'issue-r2'],
    ]);
    refusing.delete('sara');
    reachable.add('sara');
    expect(await jobs.retry('stop-r2')).toBe(true);
    await until(
      async () => (await jobs.find('stop-r2'))?.view.state,
      (s) => s === 'completed',
    );
    expect(await jobs.retry('stop-r2')).toBe(false); // only a failed job is retried
    refusing.add('sara');
    await jobs.dispatch(stop('r3', 'sara'));
    await until(
      async () => (await jobs.find('stop-r3'))?.view.state,
      (s) => s === 'failed',
    );
    expect(await jobs.dismiss('stop-r3')).toBe(true);
    expect(await jobs.find('stop-r3')).toBeUndefined();
    refusing.delete('sara');
  });

  test('a queued run is looked at once when it would turn stuck, however often its change asks', async () => {
    const at = Date.now() + 200;
    await jobs.runStuck('r9', at);
    await jobs.runStuck('r9', at);
    expect((await jobs.list('delayed')).map((j) => j.view.id)).toEqual([`stuck-r9-${at}`]);
    await until(
      () => Promise.resolve(stuckLooks),
      (s) => s.length > 0,
    );
    await Bun.sleep(100);
    expect(stuckLooks).toEqual(['r9']);
  });

  test('an import is one job per board, for its importer, its progress done of total', async () => {
    expect(await jobs.linearImport('b1', 'sara@example.com')).toBe('import-b1');
    const done = await until(
      async () => jobs.find('import-b1'),
      (j) => j?.view.state === 'completed',
    );
    expect(done?.person).toBe('sara@example.com');
    expect(done?.view).toMatchObject({ name: 'linear-import', progress: { done: 2, total: 2 }, attempts: 3 });
    expect(imported).toEqual([false]); // its first of three tries
  });

  test('a merge’s yes waits its Undo window; an undo inside it removes it, after it is too late', async () => {
    await jobs.mergeOk('m1', 'person:omar@example.com', 60_000);
    expect(await jobs.undoMerge('m1')).toBe(true);
    expect(await jobs.undoMerge('m1')).toBe(false);
    await jobs.mergeOk('m2', 'person:omar@example.com', 100);
    await until(
      () => Promise.resolve(merged),
      (m) => m.includes('m2'),
    );
    expect(merged).toEqual(['m2']);
    expect(await jobs.undoMerge('m2')).toBe(false);
  });

  test('edits to one issue made close together are pushed to Linear once', async () => {
    await jobs.linearPush('b1', 'i1');
    await jobs.linearPush('b1', 'i1');
    await jobs.linearPush('b1', 'i2');
    await until(
      () => Promise.resolve(pushed),
      (p) => p.length >= 2,
      8000,
    );
    await Bun.sleep(300);
    expect(pushed.sort()).toEqual(['i1', 'i2']);
  });

  test('an edit made while its issue’s push runs queues the next push', async () => {
    let finish = (): void => undefined;
    pushing = new Promise<void>((done) => (finish = done));
    await jobs.linearPush('b1', 'i1');
    await until(
      () => Promise.resolve(pushed),
      (p) => p.length >= 1,
      8000,
    );
    await jobs.linearPush('b1', 'i1');
    finish();
    await until(
      () => Promise.resolve(pushed),
      (p) => p.length >= 2,
      8000,
    );
    expect(pushed).toEqual(['i1', 'i1']);
  });

  test('a board with Linear gets its schedulers, the sync and the 6-hourly re-sync, removed when it is turned off', async () => {
    await jobs.linearSchedule('b9', true);
    await jobs.linearSchedule('b9', true); // again at each start: still one of each
    const keys = async () => (await queue.getJobSchedulers()).map((s) => s.key).sort();
    expect(await keys()).toEqual(['linear-b9', 'linear-resync-b9']);
    const resync = (await queue.getJobSchedulers()).find((s) => s.key === 'linear-resync-b9');
    expect([resync?.pattern, resync?.name]).toEqual(['0 */6 * * *', 'linear-resync']);
    await jobs.linearSchedule('b9', false);
    expect(await keys()).toEqual([]);
  });

  test('a deleted board’s jobs are cancelled as its owner, every other job stays', async () => {
    await jobs.dispatch(stop('c1'));
    await jobs.dispatch(stop('c2'));
    await jobs.linearPush('b7', 'i7');
    await until(
      async () => (await jobs.find('stop-c1'))?.view.state,
      (s) => s === 'retrying',
    );
    expect(await jobs.cancelFor('b7', ['issue-c1'], 'sara@example.com')).toBe(2);
    expect(await jobs.find('stop-c1')).toBeUndefined();
    expect((await cancelledJob(queue, 'stop-c1'))?.by).toBe('sara@example.com');
    expect((await queue.getJobs(['delayed', 'waiting'])).filter((j) => j.name === 'linear-push')).toEqual([]);
    expect((await jobs.find('stop-c2'))?.issue).toBe('issue-c2');
    expect(await jobs.cancelFor('b7', ['issue-c1'], 'sara@example.com')).toBe(0);
  });

  test('a re-sync it queues is the board’s one repair job, never a second beside one waiting', async () => {
    await queue.add('linear-resync', { board: 'b8' });
    await until(
      () => Promise.resolve(resyncs.length),
      (n) => n === 1,
    );
    expect(resyncs).toEqual(['b8']);
    const first = await jobs.linearRepair('b8');
    expect(await jobs.linearRepair('b8')).toBe(first); // the one there already
    const repairs = await queue.getJobs(['waiting', 'active', 'delayed']);
    expect(repairs.filter((j) => j.name === 'linear-repair')).toHaveLength(1);
  });
});
