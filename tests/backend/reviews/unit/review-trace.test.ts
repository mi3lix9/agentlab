// A review's trace end to end: the steps each scenario records, read back as conversations' timeline. The golden of each
// scenario is its steps in order, each as `step | who | how it went` (a `!` marks a step that went wrong).
import { ended, fresh, setSettings, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asc, inArray } from 'drizzle-orm';
import { events as eventsTable } from '@agentlab/platform/companion/tables';
import { COMP, FILES } from '#tests/backend/support/companion/env.ts';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';
import { trace, type TraceLine } from '#backend/src/features/conversations/index.ts';
import { GitHubError } from '#backend/src/features/github/index.ts';
import { reviewing as reviews } from '#backend/src/features/reviews/index.ts';
import * as pulls from '#backend/src/features/reviews/utils/pulls.ts';
import { transition } from '#backend/src/features/reviews/utils/lifecycle.ts';
import { resumeReview } from '#backend/src/features/reviews/utils/run.ts';
import { keyOf, machine, reviewOf, settled, state, type Json, type Task } from '#backend/src/features/tasks/index.ts';
import { FakeGitHub, REPO } from '#tests/backend/support/companion/fakes/github.ts';
import { askReview, holdReviews, type ReviewQueue } from '#tests/backend/support/companion/helpers-reviews.ts';
import { aSnapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

let gh: FakeGitHub;
let q: ReviewQueue;
const A40 = 'a'.repeat(40);
const CLEAN: Json = { head: A40, findings: [], threads: [] };

afterEach(() => {
  mock.restore();
});

beforeEach(async () => {
  await fresh();
  gh = new FakeGitHub();
  spyOn(reviews, 'app').mockReturnValue(gh);
  if (slack) spyOn(slack, 'botIn').mockResolvedValue(true);
  const platform = { title: 'app', root: '/workspace/platform', names: new Set([REPO]), vocab: new Set<string>() };
  projects.useProfiles(() => new Map([['p', platform]]));
  for (const k of ['pulls', 'review_batch', 'review_ended', 'review_reruns', 'review_stacks'] as const) delete state[k];
  COMP.db.delete(eventsTable).run();
  let n = 0;
  spyOn(t3, 'startThread').mockImplementation(() => Promise.resolve([`T_REV${(n += 1)}`, '']));
  q = holdReviews();
});

const poll = (): Promise<void> => q.poll();

async function started(number = 5922): Promise<Task> {
  expect(await askReview(REPO, number)).toBe('');
  await poll();
  return review(number);
}

function review(number: number): Task {
  const [, t] = reviews.latest(`${REPO}#${number}`);
  if (!t) throw new Error(`no review of ${number}`);
  return t;
}

async function finish(task: Task, data: Json): Promise<void> {
  const box = join(FILES, 'outbox', task.outbox);
  mkdirSync(box, { recursive: true });
  writeFileSync(join(box, 'review.json'), JSON.stringify(data));
  reviews.handOver(task, box, data);
  await settled();
  await poll();
}

const eventsOf = (keys: string[]) =>
  COMP.db
    .select()
    .from(eventsTable)
    .where(inArray(eventsTable.task, keys))
    .orderBy(asc(eventsTable.at), asc(eventsTable.id))
    .all();

// What conversations' trace makes of a review's events: those on its own key and on its request's.
function traceOf(task: Task, over: Partial<Parameters<typeof trace>[0]> = {}): TraceLine[] {
  const r = reviewOf(task);
  return trace({
    events: eventsOf([keyOf(task), ...(r.request ? [r.request] : [])]),
    ending: machine.running(task) ? 'working' : machine.outcome(task) === 'failed' ? 'failed' : 'done',
    published: Boolean(r.published),
    link: r.publish?.url ?? '',
    later: [],
    ...over,
  });
}

// A line as the golden reads it.
const gold = (lines: TraceLine[]): string[] =>
  lines.map((l) => `${l.recorded ? '' : '? '}${l.step} | ${l.actor} | ${l.ok ? 'ok' : 'wrong'}`);

// The steps every review that started records on its way: asked for, gated, its ladder sized, started.
const OPENING = ['requested | owner | ok', 'gated | system | ok'];
const SIZING = ['sized | system | wrong', 'sized | system | wrong', 'sized | system | ok'];
const STARTED = ['started | system | ok'];

describe('the trace of a review', () => {
  test('a clean review', async () => {
    const task = await started();
    await finish(task, CLEAN);
    const lines = traceOf(task);
    expect(gold(lines)).toEqual([
      ...OPENING,
      ...SIZING,
      ...STARTED,
      'handed | agent | ok',
      'publishing | system | ok',
      'posted | github | ok',
      'done | system | ok',
      'chat | system | ok', // its chat is settled
    ]);
    expect(lines.find((l) => l.step === 'gated')?.outcome).toBe('taken in turn');
    expect(lines.find((l) => l.step === 'requested')?.outcome).toBe("from the agent's review item");
    expect(lines.find((l) => l.step === 'requested')?.title).toBe('You asked for a review');
    expect(lines.find((l) => l.step === 'gated')?.title).toBe('Queued');
    expect(lines.find((l) => l.step === 'started')?.title).toBe('Review started');
    expect(lines.every((l) => l.recorded)).toBe(true);
  });

  test('a review stalled behind the usage limit and picked up again after a restart', async () => {
    const task = await started();
    machine.pause(task, Date.now(), null, null, 'limit');
    await poll();
    machine.unpause(task);
    await poll();
    const entry = state.review_batch?.prs?.at(0);
    const data = { id: `${REPO}#5922`, repo: REPO, number: 5922, origin: null, task: keyOf(task) };
    resumeReview(data, { id: entry?.job ?? '' } as never);
    const lines = traceOf(task);
    expect(gold(lines)).toEqual([
      ...OPENING,
      ...SIZING,
      ...STARTED,
      'waiting | system | ok',
      'waited | system | ok',
      'resumed | system | ok',
    ]);
    // the title says what it waits for once, and the reason and since are the step's facts
    const waiting = lines.find((l) => l.step === 'waiting');
    expect([waiting?.title, waiting?.outcome]).toEqual(['Waiting: usage limit', '']);
    // its end says so once too, with no note that repeats the title
    const waited = lines.find((l) => l.step === 'waited');
    expect([waited?.title, waited?.outcome]).toEqual(['Limit reset, starting', '']);
    const facts = eventsOf([keyOf(task)]).find(
      (e) => e.kind === 'trace' && (JSON.parse(e.detail ?? '{}') as { step: string }).step === 'waiting',
    );
    expect(JSON.parse(facts?.detail ?? '{}')).toMatchObject({ data: { why: 'limit' } });
    expect(lines.find((l) => l.step === 'resumed')?.outcome).toBe('its chat carries on');
  });

  test('a review handed over when the companion went away is posted again from its file', async () => {
    const task = await started();
    const box = join(FILES, 'outbox', task.outbox);
    mkdirSync(box, { recursive: true });
    writeFileSync(join(box, 'review-1.json'), JSON.stringify(CLEAN));
    const entry = state.review_batch?.prs?.at(0);
    if (!entry) throw new Error('no entry');
    transition(entry, 'handed', { actor: 'agent' });
    await reviews.tick(); // the restart: the next pass finds it handed and nobody posting
    await settled();
    await poll();
    expect(entry.state).toBe('changes'); // an earlier blocking finding of the fake PR still stands
    const lines = traceOf(task);
    expect(gold(lines)).toEqual([
      ...OPENING,
      ...SIZING,
      ...STARTED,
      'handed | agent | ok',
      'resumed | system | ok', // a handed review resumes as publishing
      'posted | github | ok',
      'done | system | ok',
      'chat | system | ok',
    ]);
    expect(lines.find((l) => l.step === 'resumed')?.outcome).toBe('posting it again from its review file');
  });

  test('a handed review whose file is gone fails, saying why', async () => {
    const task = await started();
    rmSync(join(FILES, 'outbox', task.outbox), { recursive: true, force: true });
    ended(task); // its chat is over: only its file was left to post
    const entry = state.review_batch?.prs?.at(0);
    if (!entry) throw new Error('no entry');
    transition(entry, 'handed', { actor: 'agent' });
    await reviews.tick();
    await settled();
    expect(entry.state).toBe('failed');
    const lines = traceOf(task, { ending: 'failed' });
    expect(gold(lines).slice(-3)).toEqual(['resumed | system | ok', 'failed | system | ok', 'chat | system | ok']);
    expect(lines.find((l) => l.step === 'failed')?.outcome).toContain('its review file is gone');
  });

  test('a review GitHub would not take', async () => {
    const task = await started();
    spyOn(pulls, 'postReview').mockRejectedValue(new GitHubError({ status: 422, detail: 'Unprocessable' }));
    await finish(task, { head: A40, findings: [{ title: 'A nit', severity: 'nit', body: 'Small.' }], threads: [] });
    const lines = traceOf(task);
    expect(gold(lines)).toEqual([
      ...OPENING,
      ...SIZING,
      ...STARTED,
      'handed | agent | ok',
      'publishing | system | ok',
      'publish_failed | github | wrong',
      'done | system | ok',
      'chat | system | ok',
    ]);
    expect(lines.find((l) => l.step === 'publish_failed')?.outcome).toBe(
      'the review itself: GitHub 422: Unprocessable',
    );
  });

  test('a call the review guard refused', async () => {
    const task = await started();
    spyOn(t3, 'snapshot').mockResolvedValue({
      ...aSnapshot(null),
      running: true,
      refusals: [[Date.now(), 'git push']],
    });
    await reviews.tick();
    await reviews.tick(); // each refusal is recorded once
    const lines = traceOf(task);
    expect(gold(lines)).toEqual([...OPENING, ...SIZING, ...STARTED, 'guard_refused | review guard | wrong']);
    expect(lines.at(-1)?.outcome).toBe('git push');
  });

  test('a request the gate turned down', async () => {
    setSettings({ reviews: false });
    const asked = await reviews.request({
      pr: { repo: REPO, number: 5922 },
      by: 'sam',
      via: 'chat',
      origin: null,
      approvedBy: null,
    });
    expect(asked.decision.kind).toBe('refuse');
    const lines = trace({ events: eventsOf([asked.id]), ending: 'failed', published: false, link: '', later: [] });
    expect(gold(lines)).toEqual(['requested | sam | ok', 'gated | system | wrong']);
    expect(lines.at(-1)?.title).toBe('Refused: reviews are turned off');
  });

  test('a review asked again links to the earlier one and back', async () => {
    const first = await started();
    await finish(first, CLEAN);
    ended(first);
    expect(await askReview(REPO, 5922)).toBe('');
    await poll();
    const again = review(5922);
    expect(keyOf(again)).not.toBe(keyOf(first));
    expect(reviewOf(again).rereview_of).toBe(keyOf(first));
    const firstAt = Date.now() - 60_000;
    const forward = traceOf(again, {
      earlier: { id: keyOf(first), title: 'the first review', at: firstAt, ending: 'changes requested' },
    });
    // the link reads at the time the earlier review was asked for, before this review's own first step
    expect(forward[0]).toMatchObject({ step: 'earlier', to: keyOf(first), outcome: 'changes requested', at: firstAt });
    const back = traceOf(first, {
      later: [{ id: keyOf(again), title: 'the second review', at: Date.now() + 60_000, ending: 'in progress' }],
    });
    expect(back.at(-1)).toMatchObject({ step: 'later', to: keyOf(again), outcome: 'in progress' });
  });

  test("a refusal of an ask for a PR that has a review is in that review's trace", async () => {
    const first = await started();
    await finish(first, CLEAN);
    ended(first);
    setSettings({ reviews: false });
    const asked = await reviews.request({
      pr: { repo: REPO, number: 5922 },
      by: 'sam',
      via: 'chat',
      origin: null,
      approvedBy: null,
    });
    expect(asked.decision.kind).toBe('refuse');
    const steps = gold(traceOf(first)).slice(-2);
    expect(steps).toEqual(['requested | sam | ok', 'gated | system | wrong']);
    expect(traceOf(first).at(-1)?.title).toBe('Refused: reviews are turned off');
  });

  test('a colleague turned away by the Reviews switch in chat leaves a request and a refusal in the trace', async () => {
    setSettings({ reviews: false });
    const said = await askReview(REPO, 5922, {
      channel: 'D_SAM',
      thread_ts: '1.0',
      trigger_ts: '1.0',
      via: 'dm',
      by: 'sam',
    });
    expect(said).toBe('Reviews are turned off right now.');
    const kept = COMP.db.select().from(eventsTable).all();
    expect(
      kept.filter((e) => e.kind === 'trace').map((e) => (JSON.parse(e.detail ?? '{}') as { step: string }).step),
    ).toEqual(['requested', 'gated']);
    // with no review to hang it on, the refusal is in the activity feed too
    expect(kept.filter((e) => e.kind === 'refused').map((e) => [e.title, e.ok])).toEqual([
      [`Review of ${REPO}#5922 turned down`, false],
    ]);
  });

  test('a PR closed since it was asked for in chat is turned down at the request, with its reason recorded', async () => {
    gh.onPull = (pr) => {
      pr['state'] = 'closed';
    };
    const asked = await reviews.request({
      pr: { repo: REPO, number: 5922 },
      by: null,
      via: 'chat',
      origin: null,
      approvedBy: null,
    });
    expect(asked.decision).toMatchObject({ kind: 'refuse', why: 'pr_closed' });
    expect(q.held).toHaveLength(0);
    const lines = trace({ events: eventsOf([asked.id]), ending: 'failed', published: false, link: '', later: [] });
    expect(gold(lines)).toEqual(['requested | owner | ok', 'gated | system | wrong']);
    expect(lines.at(-1)?.title).toBe('Refused: the PR is closed');
  });

  test('the ladder climbs are ordered before the hand-over, at the time the review gave', async () => {
    const task = await started();
    await finish(task, {
      ...CLEAN,
      advised: 2,
      escalations: [{ to: 'deep', by: 'lane a', reason: 'a subtle race' }],
    });
    const lines = traceOf(task);
    const order = lines.map((l) => l.step);
    expect(order.indexOf('climbed')).toBeGreaterThan(order.indexOf('started'));
    expect(order.lastIndexOf('climbed')).toBeLessThan(order.indexOf('handed'));
    expect(lines.filter((l) => l.step === 'climbed').map((l) => l.actor)).toEqual(['lane a', 'lead']);
  });

  test('a step after the post that goes wrong is that step, and the review stays posted', async () => {
    const task = await started();
    spyOn(COMP, 'sent').mockImplementation(() => {
      throw new Error('the messages table is locked');
    });
    await finish(task, CLEAN);
    const lines = traceOf(task);
    const trouble = lines.find((l) => l.step === 'publish_failed');
    expect(trouble?.title).toBe('Review posted, but recording it as sent failed');
    expect(trouble?.outcome).toContain('the messages table is locked');
    expect(lines.some((l) => l.step === 'posted')).toBe(true);
    expect(reviewOf(task).published).toBe(A40);
    expect(state.review_batch?.prs?.at(0)?.state ?? state.review_ended?.at(-1)?.prs?.at(0)?.state).not.toBe('failed');
  });

  test('a review a restart finds already on GitHub is not posted again', async () => {
    const task = await started();
    const box = join(FILES, 'outbox', task.outbox);
    mkdirSync(box, { recursive: true });
    writeFileSync(
      join(box, 'review-1.json'),
      JSON.stringify({ ...CLEAN, findings: [{ title: 'A nit', severity: 'nit', body: 'Small.' }] }),
    );
    const entry = state.review_batch?.prs?.at(0);
    if (!entry) throw new Error('no entry');
    transition(entry, 'handed', { actor: 'agent' });
    reviewOf(task).handed = Date.now();
    // the companion died after GitHub took the review and before it kept the result
    gh.reviews = [
      {
        user: { login: 'example-companion[bot]' },
        commit_id: A40,
        submitted_at: new Date().toISOString(),
        html_url: 'https://github.com/review/77',
      },
    ];
    const post = spyOn(pulls, 'postReview');
    await reviews.tick();
    await settled();
    await poll();
    expect(post).not.toHaveBeenCalled();
    expect(reviewOf(task).published).toBe(A40);
    expect(reviewOf(task).url).toBe('https://github.com/review/77');
    const lines = traceOf(task);
    expect(lines.find((l) => l.step === 'resumed' && l.outcome === 'resumed: already posted')?.link).toBe(
      'https://github.com/review/77',
    );
    expect(lines.some((l) => l.step === 'posted')).toBe(true);
  });
});
