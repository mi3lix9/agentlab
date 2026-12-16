// The reviews queue on a real Valkey (AGENTLAB_TEST_QUEUE): a start T3 refuses retries and ends failed with its reason,
// "Reviews at a time" holds across the queue, a batch's job runs after its reviews, and a review run again after its
// worker died continues the chat it opened, a restart never fails its job, and a usage-limit pause keeps its slot.
import { bot, ended, fresh, got, setSettings, slack, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { connection, STALLED, stopWorkers } from '@agentlab/platform/queue';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { Job, type Worker } from 'bullmq';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';
import { reviewJob, reviewing as reviews, type ReviewEntry } from '#backend/src/features/reviews/index.ts';
import { SLOT_NUDGE } from '#backend/src/features/reviews/utils/prompts.ts';
import { jobs, machine, reviewOf, state, type Task } from '#backend/src/features/tasks/index.ts';
import { FakeGitHub, REPO } from '#tests/backend/support/companion/fakes/github.ts';
import { askReview } from '#tests/backend/support/companion/helpers-reviews.ts';

const SOCKET = process.env['AGENTLAB_TEST_QUEUE'];
const FAST = { attempts: 3, backoff: { type: 'fixed', delay: 50 } }; // the default backoff waits 15 s and more

let workers: Worker[] = [];
let run = 0;
let told: string[];
let stalled = 0; // the jobs BullMQ failed as stalled, as the workers saw them
const saved = { ...reviewJob.options };

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

function reviewing(): Task[] {
  return Object.values(state.tasks).filter((t) => reviewOf(t).id);
}

function entry(number: number): ReviewEntry | undefined {
  return state.review_batch?.prs?.find((e) => e.id === `${REPO}#${number}`);
}

// The review task its job's checkpoint holds, '' before its chat opened.
async function checkpointOf(id: string): Promise<string> {
  return ((await jobs.queue('reviews').getJob(id))?.data as { task?: string } | undefined)?.task ?? '';
}

// The review's chat ended without a verdict: the pass settles it, and its job lets its slot go.
async function endReview(number: number): Promise<void> {
  const t = reviewing().find((x) => reviewOf(x).number === number);
  if (!t) throw new Error(`no review of ${number}`);
  ended(t, 'failed');
  await reviews.tick();
}

describe.skipIf(!SOCKET)('the reviews queue', () => {
  beforeEach(async () => {
    await fresh();
    for (const k of ['pulls', 'review_batch', 'review_reruns', 'review_stacks'] as const) delete state[k];
    t3Quiet();
    if (slack) spyOn(slack, 'botIn').mockResolvedValue(true);
    spyOn(reviews, 'app').mockReturnValue(new FakeGitHub());
    const platform = { title: 'app', root: '/workspace/platform', names: new Set([REPO]), vocab: new Set<string>() };
    projects.useProfiles(() => new Map([['p', platform]]));
    spyOn(t3, 'agentUp').mockResolvedValue(true);
    told = [];
    stalled = 0;
    spyOn(t3, 'startThread').mockImplementation((_p, _t, _m, requestId) => {
      told.push(requestId);
      return Promise.resolve([`T_${requestId}`, '']);
    });
    Object.assign(reviewJob.options, FAST);
    jobs.useQueues(connection(SOCKET), `-reviews-${process.pid}-${++run}`);
    workers = jobs.startWorkers({ reviews: 8 });
  });

  afterEach(async () => {
    for (const w of workers) await w.close(true); // a review job holds its slot until the review ends
    for (const q of jobs.queues()) await q.obliterate({ force: true });
    await jobs.closeQueues();
    for (const k of Object.keys(reviewJob.options)) delete (reviewJob.options as Record<string, unknown>)[k];
    Object.assign(reviewJob.options, saved);
    mock.restore();
  });

  test('a start T3 refuses is tried again and ends failed with its reason', async () => {
    spyOn(t3, 'startThread').mockImplementation((_p, _t, _m, requestId) => {
      told.push(requestId);
      return Promise.resolve([null, 'Could not reach T3']);
    });
    expect(await askReview(REPO, 5922)).toBe('');
    const id = entry(5922)?.job ?? '';
    await until('the last try', () => told.length === 3);
    await until('the job to fail', async () => (await jobs.queue('reviews').getJobState(id)) === 'failed');
    expect(told).toEqual([id, id, id]); // one request id: a start that got through once is never opened twice
    const job = await jobs.queue('reviews').getJob(id);
    expect(job?.failedReason).toContain('Could not reach T3');
    await until('the batch to end', () => !state.review_batch);
    expect(bot.text()).toContain('Could not reach T3');
    expect(reviewing()).toEqual([]);
  });

  test('reviews at a time holds across the queue', async () => {
    setSettings({ review_slots: '2' });
    await reviews.useSlots();
    for (const n of [5922, 5923, 5924]) expect(await askReview(REPO, n)).toBe('');
    await until('two started', () => told.length === 2);
    await Bun.sleep(500);
    expect(told).toHaveLength(2); // the third waits for a slot
    expect(entry(5924)?.state).toBe('requested');
    await endReview(reviewOf(got(reviewing()[0], 'review task')).number ?? 0);
    await until('the third started', () => told.length === 3);
    expect(reviewing()).toHaveLength(3);
  });

  test('a review waits out the usage limit in the queue, without using up a try, and starts once it resets', async () => {
    const resets = Date.now() + 4_000;
    spyOn(t3, 'pausedUntil').mockImplementation(() => Promise.resolve(Date.now() < resets ? resets : null));
    expect(await askReview(REPO, 5922)).toBe('');
    const id = entry(5922)?.job ?? '';
    await until('the job delayed', async () => (await jobs.queue('reviews').getJobState(id)) === 'delayed');
    await Bun.sleep(500);
    expect(told).toEqual([]); // nothing started while the agent is out of usage
    expect((await jobs.queue('reviews').getJob(id))?.attemptsMade).toBe(0);
    expect([entry(5922)?.state, entry(5922)?.wait?.why, entry(5922)?.wait?.until]).toEqual([
      'waiting',
      'limit',
      resets,
    ]);
    await until('the review started after the reset', () => told.length === 1, 20_000);
    expect(told).toEqual([id]);
  });

  test("a limit that ends wakes every review it held at once, not at each one's own look", async () => {
    let limited: number | null = Date.now() + HOUR_MS; // far off: each held job looks again only in ten minutes
    spyOn(t3, 'pausedUntil').mockImplementation(() => Promise.resolve(limited));
    for (const n of [5922, 5923]) expect(await askReview(REPO, n)).toBe('');
    const ids = [5922, 5923].map((n) => entry(n)?.job ?? '');
    const q = jobs.queue('reviews');
    for (const id of ids) await until('the job delayed', async () => (await q.getJobState(id)) === 'delayed');
    expect(entry(5922)?.wait).toMatchObject({ why: 'limit', until: limited });
    limited = null; // the re-login: the pool is free
    await reviews.tick();
    expect([entry(5922)?.state, entry(5923)?.state]).not.toContain('waiting');
    await until('both started within seconds', () => told.length === 2, 5_000);
    expect(told.sort()).toEqual([...ids].sort());
  });

  test("a sign-in that comes back wakes the review it held at once, not at the job's own look", async () => {
    expect(await askReview(REPO, 5922)).toBe('');
    await until('the first started', () => told.length === 1);
    machine.pause(got(reviewing()[0], 'review task'), Date.now(), null, null, 'signin'); // its chat waits for the sign-in
    expect(await askReview(REPO, 5923)).toBe('');
    const id = entry(5923)?.job ?? '';
    const q = jobs.queue('reviews');
    await until('the job delayed', async () => (await q.getJobState(id)) === 'delayed');
    expect(entry(5923)?.wait?.why).toBe('sign_in');
    spyOn(t3, 'loginChangedAt').mockResolvedValue(Date.now() + 5_000); // signed in again after the wait began
    await reviews.tick();
    expect(entry(5923)?.state).not.toBe('waiting');
    // promoted by the pass: it leaves delayed now, long before its hold's own look
    await until('the job promoted', async () => (await q.getJobState(id)) !== 'delayed', 1_000);
  });

  test('a queued review nobody asked for in chat is dropped before it starts, and its slot goes to none', async () => {
    setSettings({ review_slots: '1' });
    await reviews.useSlots();
    for (const n of [5922, 5923]) expect(await askReview(REPO, n)).toBe('');
    await until('the first started', () => told.length === 1);
    expect(entry(5923)?.state).toBe('requested');
    expect(await reviews.unqueue(`${REPO}#5923`, 'Withdrawn: the Docket run no longer wants it')).toBe(true);
    expect(entry(5923)?.state).toBe('stopped');
    expect(reviews.queued(`${REPO}#5923`)).toBe(false);
    await endReview(5922);
    await Bun.sleep(500);
    expect(told).toHaveLength(1); // the dropped one never opened a chat
    expect(await reviews.unqueue(`${REPO}#5922`, 'no')).toBe(false); // not queued
  });

  test('a batch ends after its reviews: its job runs once they did', async () => {
    for (const n of [5922, 5923]) expect(await askReview(REPO, n)).toBe('');
    await until('both started', () => reviewing().length === 2);
    const card = state.review_batch?.card ?? '';
    const ids = [entry(5922)?.job ?? '', entry(5923)?.job ?? ''];
    const q = jobs.queue('reviews');
    const parent = `batch-${ids[0]}`;
    expect(await q.getJobState(parent)).toBe('waiting-children');
    await endReview(5922);
    await Bun.sleep(300);
    expect(state.review_batch?.card).toBe(card); // one review still going
    await endReview(5923);
    await until('the batch to end', () => !state.review_batch);
    await until('its job to complete', async () => (await q.getJobState(parent)) === 'completed');
    const [a, b, p] = await Promise.all([q.getJob(ids[0] ?? ''), q.getJob(ids[1] ?? ''), q.getJob(parent)]);
    expect(p?.finishedOn ?? 0).toBeGreaterThanOrEqual(Math.max(a?.finishedOn ?? 0, b?.finishedOn ?? 0));
    expect(bot.messages.filter((m) => String(m['text']).startsWith('All 2 reviews done'))).toHaveLength(1);
  });

  test('a review run again after its worker died continues the chat it opened', async () => {
    let lost = false;
    type UpdateData = (this: Job, data: unknown) => Promise<void>;
    const real = Object.getOwnPropertyDescriptor(Job.prototype, 'updateData')?.value as UpdateData;
    spyOn(Job.prototype, 'updateData').mockImplementation(function updateData(this: Job, data: unknown) {
      if (this.name === 'review' && !lost) {
        lost = true;
        return Promise.reject(new TypeError('the connection dropped')); // the chat opened, its checkpoint never written
      }
      return real.call(this, data);
    });
    expect(await askReview(REPO, 5922)).toBe('');
    const id = entry(5922)?.job ?? '';
    await until('the second run', () => told.length === 2);
    const checkpoint = async (): Promise<string> =>
      ((await jobs.queue('reviews').getJob(id))?.data as { task?: string } | undefined)?.task ?? '';
    await until('its checkpoint', async () => Boolean(await checkpoint()));
    expect(told).toEqual([id, id]); // the same request: the agent hands back the chat the first run opened
    expect(reviewing()).toHaveLength(1);
    expect(reviewing()[0]?.thread).toBe(`T_${id}`);
    expect(entry(5922)?.state).toBe('reviewing');
  });

  test('a review asked again waits for the running review of its PR, unless that review has no active job', async () => {
    const gh = new FakeGitHub();
    spyOn(reviews, 'app').mockReturnValue(gh);
    expect(await askReview(REPO, 5922)).toBe('');
    const first = entry(5922)?.job ?? '';
    await until('its checkpoint', async () => Boolean(await checkpointOf(first)));
    gh.onPull = (pr) => {
      (pr['head'] as { sha: string }).sha = 'b'.repeat(40); // pushed to since
    };
    expect(await askReview(REPO, 5922)).toBe('');
    const second = state.review_batch?.prs?.findLast((e) => e.id === `${REPO}#5922`)?.job ?? ''; // the newest entry
    expect(second).not.toBe(first);
    await Bun.sleep(300);
    expect(told).toEqual([first]); // the second waits while the first's job holds its review
    const q = jobs.queue('reviews');
    await stopWorkers(workers);
    await (await q.getJob(first))?.remove(); // the first's job is gone, its review still marked running
    workers = jobs.startWorkers({ reviews: 8 });
    await until('the second review to start', () => told.includes(second));
    expect(told).toEqual([first, second]);
  });

  test('a restart mid-review puts its job back in line: no stall, no failure, no second review', async () => {
    expect(await askReview(REPO, 5922)).toBe('');
    const id = entry(5922)?.job ?? '';
    const q = jobs.queue('reviews');
    await until('its checkpoint', async () => Boolean(await checkpointOf(id)));
    for (let n = 0; n < 3; n++) {
      await stopWorkers(workers); // a deploy's SIGTERM, three times over
      expect(await q.getJobState(id)).toBe('waiting');
      workers = jobs.startWorkers({ reviews: 8 });
      await until('the job running again', async () => (await q.getJobState(id)) === 'active');
    }
    const client = await q.backend.client;
    expect(await client.hget(q.toKey(id), 'stc')).toBeNull();
    expect(told).toEqual([id]); // one chat, followed by every run
    await endReview(5922);
    await until('the job to complete', async () => (await q.getJobState(id)) === 'completed');
  });

  // Six reviews asked for, four slots: the first four have chats, the last two wait for a slot.
  async function sixAsked(): Promise<string[]> {
    setSettings({ review_slots: '4' });
    await reviews.useSlots();
    const numbers = [5922, 5923, 5924, 5925, 5926, 5927];
    for (const n of numbers) expect(await askReview(REPO, n)).toBe('');
    await until('four started', () => told.length === 4);
    await Bun.sleep(300);
    expect(told).toHaveLength(4);
    return numbers.map((n) => entry(n)?.job ?? '');
  }

  // The usage limit stops every chat that works: the pass marks each review paused.
  async function limitHits(): Promise<void> {
    const now = Date.now();
    for (const t of reviewing()) machine.pause(t, now, now + HOUR_MS, null);
    await reviews.tick();
  }

  test('reviews paused for the usage limit keep their slots, so only four resume and the next starts as one ends', async () => {
    const ids = await sixAsked();
    const q = jobs.queue('reviews');
    await limitHits();
    for (const n of [5922, 5923, 5924, 5925]) expect(entry(n)?.state).toBe('waiting');
    await Bun.sleep(300);
    expect(await q.getActiveCount()).toBe(4); // the limit freed no slot: the last two are still queued
    expect(told).toHaveLength(4);
    expect([entry(5926)?.state, entry(5926)?.wait?.why]).toEqual(['waiting', 'slot']); // no free slot: it says so
    for (const t of reviewing()) machine.unpause(t); // the limit reset: the nudges woke the four chats
    await reviews.tick();
    await Bun.sleep(300);
    expect(told).toHaveLength(4); // never more than four reviews work
    expect(reviewing().filter((t) => machine.running(t))).toHaveLength(4);
    await endReview(5922);
    await until('the fifth started', () => told.length === 5);
    expect(told[4]).toBe(ids[4]); // oldest first
    await Bun.sleep(300);
    expect(told).toHaveLength(5);
  });

  test('a restart in the middle of the limit keeps the four slots held', async () => {
    await sixAsked();
    const q = jobs.queue('reviews');
    await limitHits();
    await stopWorkers(workers); // a deploy's SIGTERM
    workers = jobs.startWorkers({ reviews: 8 });
    await until('four jobs running again', async () => (await q.getActiveCount()) === 4);
    await Bun.sleep(300);
    expect(await q.getActiveCount()).toBe(4);
    expect(told).toHaveLength(4); // no review of the last two, and none opened twice
    expect(reviewing()).toHaveLength(4);
  });

  test('reviews working beyond the cap whatever the cause are held, and a freed slot resumes the oldest held first', async () => {
    setSettings({ review_slots: '6' });
    await reviews.useSlots();
    const numbers = [5922, 5923, 5924, 5925, 5926, 5927];
    for (const n of numbers) expect(await askReview(REPO, n)).toBe('');
    await until('six started', () => told.length === 6);
    const stopped: string[] = [];
    spyOn(t3, 'snapshot').mockResolvedValue({ running: true, started: true, workers: [] } as never);
    const sent: [string, string][] = [];
    spyOn(t3, 'stop').mockImplementation((thread) => {
      stopped.push(thread);
      return Promise.resolve({ ok: true } as never);
    });
    spyOn(t3, 'send').mockImplementation((thread, message) => {
      sent.push([thread, message]);
      return Promise.resolve({ ok: true, delivery: 'sent' } as never);
    });
    setSettings({ review_slots: '4' }); // six chats work, four may: the same state a restart or a lost slot leaves
    await reviews.tick();
    const heldNow = (): number[] =>
      numbers.filter((n) => reviewing().some((t) => reviewOf(t).number === n && machine.paused(t)?.why === 'slot'));
    expect(heldNow()).toEqual([5926, 5927]); // the newest two
    expect(stopped).toHaveLength(2);
    await reviews.tick();
    expect(stopped).toHaveLength(2); // held once
    expect(sent).toEqual([]); // no slot is free
    await endReview(5922);
    await until('the oldest held told to go on', () => sent.length === 1);
    expect(sent[0]?.[1]).toBe(SLOT_NUDGE);
    expect(sent[0]?.[0]).toBe(`T_${told[4]}`); // 5926 first
    await reviews.tick();
    expect(sent).toHaveLength(1); // 5927 waits: 5926 holds the freed slot
    expect(entry(5926)?.state).toBe('waiting');
  });

  test('what a review job has left once its worker went away depends on its chat', async () => {
    expect(await askReview(REPO, 5922)).toBe('');
    const id = entry(5922)?.job ?? '';
    const data = { id: `${REPO}#5922`, repo: REPO, number: 5922, origin: null };
    expect(reviews.resumeReview(data)).toBe('again'); // no chat opened yet: it starts over (the start is keyed by the job)
    expect(reviews.resumeReview({ ...data, task: 'gone' })).toBe('lost'); // a chat this companion no longer knows
    await until('its checkpoint', async () => Boolean(await checkpointOf(id)));
    expect(reviews.resumeReview({ ...data, task: await checkpointOf(id) })).toBe('continues'); // its chat runs on in the agent
  });

  // BullMQ's stall limit made small, so a few killed workers fail the job as stalled.
  const FAST_STALL = { lockDuration: 1000, stalledInterval: 500, maxStalledCount: 1 };

  // Workers that notice a lost lock fast (the job is let go and picked up again, so it holds a 1 s lock from here on).
  async function fastWorkers(): Promise<void> {
    await stopWorkers(workers);
    // the slow workers' last look keeps every worker from looking again for their 30 s
    const q = jobs.queue('reviews');
    await (await q.backend.client).del(q.toKey('stalled-check'));
    workers = jobs.startWorkers({ reviews: 8 }, FAST_STALL);
    for (const w of workers) {
      w.on('failed', (_job, error) => {
        if (error.message === STALLED) stalled += 1;
      });
    }
  }

  // The process "dies": every worker is cut off with its locks held, and the next start's workers notice later.
  async function crash(): Promise<void> {
    for (const w of workers) await w.close(true);
    workers = [];
  }

  // A review asked for, its chat opened and its job running with a short lock.
  async function reviewRunningFast(): Promise<{ id: string; q: ReturnType<typeof jobs.queue> }> {
    expect(await askReview(REPO, 5922)).toBe('');
    const id = entry(5922)?.job ?? '';
    const q = jobs.queue('reviews');
    await until('its checkpoint', async () => Boolean(await checkpointOf(id)));
    await fastWorkers();
    await until('the job running again', async () => (await q.getJobState(id)) === 'active');
    return { id, q };
  }

  test('a review whose worker keeps dying is stalled out again and again, and still completes with its one chat', async () => {
    const { id, q } = await reviewRunningFast();
    for (let deaths = 0; deaths < 6 && stalled === 0; deaths++) {
      await crash();
      await fastWorkers(); // the restart: its workers find the lock gone about a second later
      await until('the job running again', async () => (await q.getJobState(id)) === 'active', 30_000);
      await Bun.sleep(1_500);
    }
    await until('BullMQ to have failed it as stalled', () => stalled > 0, 30_000);
    // not failed for good: its worker put it back, and the next run follows the same chat
    await until('the job running again', async () => (await q.getJobState(id)) === 'active', 30_000);
    expect(told).toEqual([id]); // one chat, followed by every run
    await endReview(5922);
    await until('the job to complete', async () => (await q.getJobState(id)) === 'completed');
  }, 120_000);

  test('a review that ended while its worker was away completes its job when it is put back, without a second chat', async () => {
    const { id, q } = await reviewRunningFast();
    await crash(); // the process died with the job active
    await endReview(5922); // the chat ended and the pass settled it, with no worker running
    const client = await q.backend.client;
    await client.hset(q.toKey(id), { stc: 5 }); // restarts stalled it past the limit already
    await fastWorkers();
    await until('the job to complete', async () => (await q.getJobState(id)) === 'completed', 30_000);
    expect(stalled).toBeGreaterThan(0); // BullMQ did fail it as stalled
    // its run found the review over (its verdict, or its batch already ended) and handed that back, opening and posting nothing
    expect(['failed', 'gone']).toContain(String((await q.getJob(id))?.returnvalue));
    expect(told).toEqual([id]);
  }, 60_000);

  test('a review job whose chat is no longer known stays failed, said as a restart cut it', async () => {
    const { id, q } = await reviewRunningFast();
    await crash();
    await (
      await q.getJob(id)
    )?.updateData({ id: `${REPO}#5922`, repo: REPO, number: 5922, origin: null, task: 'gone' });
    const client = await q.backend.client;
    await client.hset(q.toKey(id), { stc: 5 });
    await fastWorkers();
    await until('the job to fail', async () => (await q.getJobState(id)) === 'failed', 30_000);
    await Bun.sleep(700);
    expect(await q.getJobState(id)).toBe('failed'); // its work is gone: genuinely failed, not put back
    expect((await q.getJob(id))?.failedReason).toBe(STALLED);
  }, 60_000);

  test('a start that really fails still fails the review, restarts or not', async () => {
    spyOn(t3, 'startThread').mockImplementation((_p, _t, _m, requestId) => {
      told.push(requestId);
      return Promise.resolve([null, 'T3 says no']);
    });
    expect(await askReview(REPO, 5922)).toBe('');
    const id = entry(5922)?.job ?? '';
    await until('the job to fail', async () => (await jobs.queue('reviews').getJobState(id)) === 'failed');
    expect((await jobs.queue('reviews').getJob(id))?.failedReason).toContain('T3 says no');
    expect(stalled).toBe(0);
  });
});
