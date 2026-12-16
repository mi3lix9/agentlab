// A pull request's author stopping, pausing and resuming the companion's reviews of their own pull requests, and a PR asked
// for again while its review runs or waits.
import { bot, ended, fresh, receive, setSettings, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FILES } from '#tests/backend/support/companion/env.ts';
import { chat } from '#backend/src/features/channels/index.ts';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import * as requests from '#backend/src/features/cases/utils/requests.ts';
import { reviewing as reviews, type Origin, type ReviewEntry } from '#backend/src/features/reviews/index.ts';
import { machine, reviewOf, settled, state, type Json, type Task } from '#backend/src/features/tasks/index.ts';
import { FakeGitHub, REPO } from '#tests/backend/support/companion/fakes/github.ts';
import { askReview, holdReviews, type ReviewQueue } from '#tests/backend/support/companion/helpers-reviews.ts';
import { aSnapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

const AUTHOR = 'U_ALEX'; // the author's chat user, paired with the GitHub login below
const LOGIN = 'sam-example';
const OTHER = 'other-example'; // a PR written by someone this chat user is not
const head = (c: string): string => c.repeat(40);
const A40 = head('a');

let gh: FakeGitHub;
let q: ReviewQueue;
let said: string[]; // what the model was asked
let tiers: string[]; // and on which tier
let answers: string[]; // what it answers, one per call
let live: string; // the head GitHub says the PR has

const route = (m: Parameters<typeof routing.route>[0]) => routing.route(m);
const poll = (): Promise<void> => q.poll();

afterEach(() => {
  mock.restore();
});

beforeEach(async () => {
  await fresh();
  gh = new FakeGitHub();
  live = A40;
  gh.onPull = (pr) => {
    (pr['head'] as { sha: string }).sha = live;
  };
  spyOn(reviews, 'app').mockReturnValue(gh);
  if (slack) spyOn(slack, 'botIn').mockResolvedValue(true);
  spyOn(requests, 'ownDm').mockResolvedValue(true);
  projects.useProfiles(
    () =>
      new Map([['p', { title: 'app', root: '/workspace/platform', names: new Set([REPO]), vocab: new Set<string>() }]]),
  );
  for (const k of [
    'github_people',
    'github_repos',
    'pulls',
    'review_batch',
    'review_ended',
    'review_reruns',
  ] as const) {
    delete state[k];
  }
  setSettings({ github_people: [{ github: LOGIN, slack: AUTHOR }] });
  said = [];
  tiers = [];
  answers = [];
  spyOn(t3, 'triage').mockImplementation((prompt, model) => {
    said.push(prompt);
    tiers.push(String(model));
    return Promise.resolve({ ok: true, text: answers.shift() ?? '{"action": "none"}', error: '' });
  });
  spyOn(t3, 'startThread').mockImplementation(() => Promise.resolve([`T_REV${said.length}${Math.random()}`, '']));
  q = holdReviews();
});

const pulled = (authors: Record<number, string>): void => {
  state.pulls = Object.entries(authors).map(([n, author]) => ({
    id: `${REPO}#${n}`,
    repo: REPO,
    number: Number(n),
    title: `PR ${n}`,
    url: '',
    draft: false,
    author,
    avatar: '',
    labels: [],
    additions: 0,
    deletions: 0,
    created: '',
    updated: '',
    head: A40,
    ci: '',
  }));
};

const reviewsOf = (n: number): Task[] =>
  Object.values(state.tasks)
    .filter((t) => reviewOf(t).number === n)
    .toSorted((a, b) => (a.start < b.start ? -1 : 1));
const batch = (): ReviewEntry[] => state.review_batch?.prs ?? [];

async function started(n: number): Promise<Task> {
  expect(await askReview(REPO, n)).toBe('');
  await poll();
  const t = reviewsOf(n).at(-1);
  if (!t) throw new Error('not started');
  return t;
}

async function published(task: Task, sha = A40): Promise<void> {
  const box = join(FILES, 'outbox', task.outbox);
  mkdirSync(box, { recursive: true });
  writeFileSync(join(box, 'review.json'), JSON.stringify({ head: sha, findings: [], qa: { verdict: 'skipped' } }));
  reviews.handOver(task, box, { head: sha, findings: [], qa: { verdict: 'skipped' } });
  await settled();
  ended(task, 'answered');
  await poll();
}

const dm = (ts: string, text: string, who = AUTHOR): Json => ({
  channel: 'D_ALEXBOT',
  channel_type: 'im',
  ts,
  user: who,
  text,
});

// A colleague's ask in chat, as fromSlack makes its origin.
const askedBy = (user: string): Origin => {
  chat.heard('D_ALEXBOT', '1.0', '1.0', user); // the message they asked in, as the listener hears it
  return { channel: 'D_ALEXBOT', thread_ts: '1.0', trigger_ts: '1.0', via: 'test', by: user };
};

// What the companion posted in the author's direct chat with it, plain text.
const told = (): string[] => bot.messages.filter((m) => m['channel'] === 'D_ALEXBOT').map((m) => String(m['text']));

function stoppable(): string[] {
  const stopped: string[] = [];
  spyOn(t3, 'snapshot').mockResolvedValue({ ...aSnapshot('completed'), workers: [] });
  spyOn(t3, 'stop').mockImplementation((thread) => {
    stopped.push(thread);
    return Promise.resolve({ ok: true });
  });
  spyOn(t3, 'settles').mockResolvedValue(true);
  return stopped;
}

describe('an author stops their own reviews', () => {
  test('the last two running reviews of their pull requests stop, through the owner Stop path, and they are told which', async () => {
    pulled({ 5922: LOGIN, 5923: LOGIN });
    const one = await started(5922);
    const two = await started(5923);
    const stopped = stoppable();
    answers.push('{"action": "stop", "which": "recent", "count": 2}');
    await receive(route, dm('90.1', 'why do you request so much / cancel the last 2 reviews'), false);
    await poll();
    expect(stopped.toSorted()).toEqual([one.thread, two.thread].toSorted());
    expect([one, two].map((t) => machine.outcome(t))).toEqual(['stopped', 'stopped']);
    const reply = told().at(-1) ?? '';
    expect(reply).toContain('Stopped the reviews of');
    expect(reply).toContain('app#5922');
    expect(reply).toContain('app#5923');
    expect(reviews.isPaused(`${REPO}#5922`)).toBe(false); // a stop is not a pause
    expect(said.at(-1)).toContain('cancel the last 2 reviews'); // the model was asked, the words are not matched
    expect(tiers.at(-1)).toBe('quick');
  });

  test('the author is named as who stopped it, not "you"', async () => {
    pulled({ 5922: LOGIN });
    await started(5922);
    stoppable();
    answers.push('{"action": "stop", "which": "all"}');
    await receive(route, dm('90.7', 'stop it'), false);
    await poll();
    const e = batch().at(0) ?? Object.values(state.review_ended ?? []).flatMap((b) => b.prs ?? [])[0];
    expect(e?.detail).toContain(' stopped it');
    expect(e?.detail).not.toContain('you stopped it');
  });

  test('a queued review leaves its queue', async () => {
    pulled({ 5922: LOGIN });
    expect(await askReview(REPO, 5922)).toBe('');
    expect(batch().map((e) => e.state)).toEqual(['requested']);
    answers.push('{"action": "stop", "which": "all"}');
    await receive(route, dm('90.2', 'please stop reviewing my PR'), false);
    expect(batch().map((e) => e.state)).toEqual(['stopped']);
    expect(told().at(-1)).toContain('Stopped the review of');
  });

  test("a request about someone else's pull request is declined and nothing stops", async () => {
    pulled({ 5922: LOGIN, 5930: OTHER });
    await started(5930);
    const stopped = stoppable();
    answers.push('{"action": "stop", "which": "named", "numbers": [5930]}');
    await receive(route, dm('90.3', 'stop the review of #5930'), false);
    await poll();
    expect(stopped).toEqual([]);
    expect(batch().map((e) => e.state)).toEqual(['reviewing']);
    expect(told().at(-1)).toContain('only stop reviews of your own pull requests');
  });

  test('which of several is asked back only when it cannot be told', async () => {
    pulled({ 5922: LOGIN, 5923: LOGIN });
    await started(5922);
    await started(5923);
    const stopped = stoppable();
    answers.push('{"action": "stop", "which": "unclear"}');
    await receive(route, dm('90.4', 'stop that review'), false);
    expect(stopped).toEqual([]);
    expect(told().at(-1)).toContain('Which of your reviews?');
  });

  test('a message that asks nothing about reviews goes on as it would, and a person with no pull request costs no model call', async () => {
    pulled({ 5930: OTHER });
    await receive(route, dm('90.5', 'cancel the last 2 reviews'), false);
    expect(said).toEqual([]);
    pulled({ 5922: LOGIN });
    await receive(route, dm('90.6', `review https://github.com/${REPO}/pull/5922`), false);
    expect(said).toHaveLength(1); // asked, answered "none"
    expect(batch().map((e) => e.id)).toEqual([`${REPO}#5922`]); // and the review it asked for was queued as ever
  });
});

describe('a paused pull request', () => {
  test("turns down a colleague's ask until its author resumes, and the owner's ask lifts it", async () => {
    pulled({ 5922: LOGIN });
    answers.push('{"action": "pause", "which": "all"}');
    await receive(route, dm('91.1', 'pause the reviews of my PRs'), false);
    expect(reviews.isPaused(`${REPO}#5922`)).toBe(true);
    expect(told().at(-1)).toContain('Paused');
    expect(await askReview(REPO, 5922, askedBy('U_ALI'))).toContain('paused');
    expect(said).toHaveLength(1); // only the author's own message was asked about
    expect(batch()).toEqual([]);
    answers.push('{"action": "resume"}');
    await receive(route, dm('91.2', 'ok, reviews on again'), false);
    expect(reviews.isPaused(`${REPO}#5922`)).toBe(false);
    expect(told().at(-1)).toContain('on again');
    expect(await askReview(REPO, 5922, askedBy('U_ALI'))).toBe('');
  });

  test("is reviewed when its author asks for it, which lifts the pause, and a colleague's ask is still turned down", async () => {
    pulled({ 5922: LOGIN });
    answers.push('{"action": "pause", "which": "all"}');
    await receive(route, dm('91.4', 'pause please'), false);
    const why = await askReview(REPO, 5922, askedBy('U_ALI'));
    expect(why).toContain('its author paused it');
    expect(reviews.isPaused(`${REPO}#5922`)).toBe(true);
    expect(await askReview(REPO, 5922, askedBy(AUTHOR))).toBe('');
    expect(reviews.isPaused(`${REPO}#5922`)).toBe(false);
    expect(batch().map((e) => e.state)).toEqual(['requested']);
  });

  test("is reviewed when the owner asks (the hub's Review button, a hand-over), which lifts the pause", async () => {
    pulled({ 5922: LOGIN });
    answers.push('{"action": "pause", "which": "all"}');
    await receive(route, dm('91.3', 'pause please'), false);
    expect(reviews.isPaused(`${REPO}#5922`)).toBe(true);
    expect(await askReview(REPO, 5922)).toBe('');
    expect(reviews.isPaused(`${REPO}#5922`)).toBe(false);
    expect(batch().map((e) => e.state)).toEqual(['requested']);
  });
});

describe('a PR asked for again', () => {
  test('three asks while one review runs give exactly one more review, at the last head', async () => {
    pulled({ 5922: LOGIN });
    const first = await started(5922); // running, at the first head
    expect(reviewOf(first).head).toBe(A40);
    live = head('b');
    expect(await askReview(REPO, 5922)).toBe(''); // pushed to meanwhile: one queued behind the running one
    live = head('c');
    expect(await askReview(REPO, 5922)).toContain('already being reviewed'); // meets that queued one
    live = head('d');
    expect(await askReview(REPO, 5922)).toContain('already being reviewed');
    expect(batch().filter((e) => e.state === 'requested')).toHaveLength(1);
    await poll();
    expect(reviewsOf(5922)).toHaveLength(1); // it waits for the running review
    setSystemTime(new Date(Date.now() + 60_000)); // a review's folder is named by the second it starts in
    await published(first);
    expect(reviewsOf(5922)).toHaveLength(2);
    expect(reviewOf(reviewsOf(5922).at(-1) as Task).head).toBe(head('d'));
  });

  test('an ask while the running review is of the PR head as it stands queues nothing', async () => {
    pulled({ 5922: LOGIN });
    await started(5922);
    expect(await askReview(REPO, 5922)).toContain('already being reviewed');
    expect(batch().filter((e) => e.state === 'requested')).toEqual([]);
  });
});
