// The owner's agent hands a Docket card's PR to the companion and gets its verdict back (tests/test_docket_reviews.py).
import { fresh } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { Handover } from '@agentlab/core/bridge';
import { titleOf } from '@agentlab/platform/queue';
import { stamp } from '@agentlab/t3/db';
import { handing as handovers, handoverJob, reviewing as reviews } from '#backend/src/features/reviews/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { jobs, machine, tasking as tasks, type Task } from '#backend/src/features/tasks/index.ts';

type Item = Awaited<ReturnType<typeof t3.handovers>>[number];
type Back = Parameters<typeof t3.handBack>[0];
let asked: [string, number][];
let back: Back[];
let waiting: Item[];
let taken: string[];
let gone: string[]; // hand-overs the run withdrew before the companion took them
type Requested = Awaited<ReturnType<typeof reviews.request>>;
const goes: Requested = { id: 'review-x', decision: { kind: 'queue', mode: 'behind' }, entry: null };
const refused = (why: 'already_going' | 'same_head' | 'no_app', text: string): Requested => ({
  id: 'review-x',
  decision: { kind: 'refuse', why, text },
  entry: null,
});

afterEach(() => {
  mock.restore();
});

beforeEach(async () => {
  await fresh();
  asked = [];
  back = [];
  waiting = [];
  taken = [];
  gone = [];
  spyOn(reviews, 'request').mockImplementation(({ pr }) => {
    asked.push([pr.repo, pr.number]);
    return Promise.resolve(goes);
  });
  spyOn(t3, 'takeHandover').mockImplementation((id) => {
    taken.push(id);
    return Promise.resolve(!gone.includes(id));
  });
  spyOn(reviews, 'queued').mockReturnValue(false);
  spyOn(t3, 'handovers').mockImplementation(() => Promise.resolve(waiting));
  spyOn(t3, 'handBack').mockImplementation((b) => {
    back.push(b);
    return Promise.resolve();
  });
});

function reviewTask(start: string, { published = true, blocking = 0, running = false } = {}): Task {
  const review = {
    id: 'acme/app#12',
    summary: 'One bug',
    url: 'https://github.com/acme/app/pull/12#review',
    ...(published && { published: 'abc', counts: { findings: 1, blocking, open: 0, open_blocking: 0, qa: '' } }),
  };
  spyOn(machine, 'running').mockReturnValue(running);
  return { start, review } as unknown as Task;
}

function latestIs(task: Task): void {
  spyOn(reviews, 'latest').mockReturnValue(['k', task]);
}

const item = (id: string, number = 12, kind: Item['kind'] = 'review', repo = 'acme/app'): Item => ({
  id,
  kind,
  repo,
  number,
  state: 'open',
});

test('a handed pr is reviewed and its verdict handed back', async () => {
  latestIs(reviewTask('2020-01-01T00:00:00.000Z')); // an older one
  waiting = [item('card-1')];
  const took = stamp();
  await handovers.tick();
  expect(asked).toEqual([['acme/app', 12]]);
  expect(back).toEqual([]); // only an older review so far
  expect(jobs.inlineRuns().find((r) => r.name === 'handover')?.id).toBe('handover-card-1');

  const later = stamp();
  const it = { ...item('card-1'), asked: took };
  latestIs(reviewTask(later, { running: true }));
  expect(await handovers.follow(it, took)).toBe(false);
  latestIs(reviewTask(later, { blocking: 1 }));
  expect(await handovers.follow(it, took)).toBe(true);
  expect(back).toEqual([
    {
      id: 'card-1',
      state: 'done',
      verdict: 'changes',
      summary: 'One bug',
      url: 'https://github.com/acme/app/pull/12#review',
      head: 'abc',
      findings: 1,
    },
  ]);
  await handovers.tick(); // the same hand-over again: its job already ran
  expect(asked).toHaveLength(1);
  expect(taken).toEqual(['card-1']); // marked taken once, before its review was asked for
});

test("a hand-over's job says what it is and links its PR", () => {
  expect(titleOf([handoverJob], { name: 'handover', data: item('card-1') })).toBe('Review acme/app#12 for Docket');
  expect(handoverJob.link?.(item('card-1'))).toEqual({
    label: 'acme/app#12',
    href: 'https://github.com/acme/app/pull/12',
  });
});

test('a clean published review is handed back as approve', async () => {
  latestIs(reviewTask(stamp()));
  expect(await handovers.follow(item('card-1'), '2020-01-01T00:00:00.000Z')).toBe(true);
  const handed = back[0];
  expect(handed?.state === 'done' && handed.verdict).toBe('approve');
});

test('an approval hands back how many findings it leaves open: its new ones and the earlier ones still standing', async () => {
  const task = reviewTask(stamp());
  const counts = { findings: 2, blocking: 0, open: 1, open_blocking: 0, qa: '' };
  latestIs({ ...task, review: { ...task.review, counts } });
  expect(await handovers.follow(item('card-1'), '2020-01-01T00:00:00.000Z')).toBe(true);
  expect(back[0]).toMatchObject({ state: 'done', verdict: 'approve', findings: 3 });
});

test('without a github app or a published review the agent is told to review itself', async () => {
  spyOn(reviews, 'request').mockResolvedValue(refused('no_app', 'the GitHub App is not set up yet'));
  waiting = [item('card-1'), item('card-2', 1, 'review', 'not a repo')];
  await handovers.tick();
  // refused at once: the agent does not wait out any window
  expect(back).toEqual([
    { id: 'card-1', state: 'refused', problem: 'the GitHub App is not set up yet' },
    { id: 'card-2', state: 'refused', problem: 'the GitHub App is not set up yet' },
  ]);
  latestIs(reviewTask(stamp(), { published: false }));
  spyOn(machine, 'outcome').mockReturnValue('failed');
  expect(await handovers.follow(item('card-3'), '2020-01-01T00:00:00.000Z')).toBe(true);
  expect(back.at(-1)).toEqual({
    id: 'card-3',
    state: 'refused',
    problem: 'the review ended without publishing (failed)',
  });
});

test('a review already going counts for the hand over', async () => {
  const going = reviewTask('2026-12-01T09:00:00.000Z', { running: true });
  latestIs(going);
  spyOn(reviews, 'request').mockResolvedValue(refused('already_going', 'acme/app#12 is already being reviewed'));
  expect(await handovers.take(item('card-1'))).toEqual({ asked: '2026-12-01T09:00:00.000Z' });
});

test('only reviews are handed over: merges run as the owner, never as the companion', () => {
  expect(Handover.safeParse({ id: 'card-1', kind: 'merge', repo: 'acme/app', number: 12 }).success).toBe(false);
});

test('a hand over id becomes a job id without colons', () => {
  expect(handovers.jobIdOf('docket:card/1')).toBe('handover-docket-card-1');
});

test('bug 6: a hand-over the run withdrew (its owner stopped the run) has its running review stopped, never queued', async () => {
  const task = reviewTask(stamp(), { published: false, running: true });
  latestIs(task);
  const stopped: Task[] = [];
  spyOn(tasks, 'stopByOwner').mockImplementation((t) => {
    stopped.push(t);
    return Promise.resolve('');
  });
  waiting = [{ ...item('card-5'), state: 'withdrawn' }];
  await handovers.tick();
  expect(stopped).toEqual([task]);
  expect(asked).toEqual([]);
  expect(jobs.inlineRuns().some((r) => r.id === 'handover-card-5')).toBe(false);
});

test('a withdrawn hand-over whose review is not running is left alone', async () => {
  latestIs(reviewTask(stamp(), { published: false, running: false }));
  const stop = spyOn(tasks, 'stopByOwner');
  waiting = [{ ...item('card-6'), state: 'withdrawn' }];
  await handovers.tick();
  expect(stop).not.toHaveBeenCalled();
});

test('a review its owner stopped is withdrawn, not refused: the run waits on them', async () => {
  latestIs(reviewTask(stamp(), { published: false }));
  spyOn(machine, 'outcome').mockReturnValue('stopped');
  expect(await handovers.follow(item('card-4'), '2020-01-01T00:00:00.000Z')).toBe(true);
  expect(back.at(-1)).toEqual({ id: 'card-4', state: 'withdrawn', problem: 'the owner stopped the review' });
});

test('a hand-over the run withdrew before the companion took it is never reviewed', async () => {
  latestIs(reviewTask('2020-01-01T00:00:00.000Z'));
  gone = ['card-7'];
  waiting = [item('card-7')];
  await handovers.tick();
  expect(taken).toEqual(['card-7']);
  expect(asked).toEqual([]);
  expect(back).toEqual([]);
});

test('a withdrawn hand-over whose review still waits to start has it dropped, never started', async () => {
  latestIs(reviewTask('2020-01-01T00:00:00.000Z'));
  const dropped: string[] = [];
  spyOn(reviews, 'unqueue').mockImplementation((pr) => {
    dropped.push(pr);
    return Promise.resolve(true);
  });
  const stop = spyOn(tasks, 'stopByOwner');
  waiting = [{ ...item('card-8'), state: 'withdrawn' }];
  await handovers.tick();
  expect(dropped).toEqual(['acme/app#12']);
  expect(stop).not.toHaveBeenCalled();
});

test('a hand-over of a head already reviewed and published hands that verdict back; a new head is reviewed', async () => {
  latestIs(reviewTask('2020-01-01T00:00:00.000Z')); // published at abc, approving
  const ask = spyOn(reviews, 'request').mockResolvedValue(refused('same_head', 'that head was reviewed'));
  waiting = [item('card-9')];
  await handovers.tick();
  expect(back).toEqual([
    {
      id: 'card-9',
      state: 'done',
      verdict: 'approve',
      summary: 'One bug',
      url: 'https://github.com/acme/app/pull/12#review',
      head: 'abc',
      findings: 1,
    },
  ]);

  ask.mockResolvedValue(goes); // pushed since
  waiting = [item('card-10')];
  await handovers.tick();
  expect(ask).toHaveBeenCalledTimes(2); // the same head is a refusal that keeps the verdict, the new head a request
});
