// The one entry for a review, `reviews.request`: each source (chat, hub, Docket, the agent's own item) asks the same way and
// is answered by the same gate, its decision recorded with its reason and its job the request itself.
import { fresh, setSettings, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { asc, eq } from 'drizzle-orm';
import { events as eventsTable } from '@agentlab/platform/companion/tables';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';
import { reviewing as reviews, type Origin } from '#backend/src/features/reviews/index.ts';
import { state } from '#backend/src/features/tasks/index.ts';
import { FakeGitHub, REPO } from '#tests/backend/support/companion/fakes/github.ts';
import { holdReviews, type ReviewQueue } from '#tests/backend/support/companion/helpers-reviews.ts';

let q: ReviewQueue;
const PR = { repo: REPO, number: 5922 };
const origin = (by?: string): Origin => ({
  channel: 'D_OWNER',
  thread_ts: '1.0',
  trigger_ts: '1.0',
  via: 'dm',
  ...(by ? { by } : {}),
});

afterEach(() => {
  mock.restore();
});

beforeEach(async () => {
  await fresh();
  spyOn(reviews, 'app').mockReturnValue(new FakeGitHub());
  if (slack) spyOn(slack, 'botIn').mockResolvedValue(true);
  const platform = { title: 'app', root: '/workspace/platform', names: new Set([REPO]), vocab: new Set<string>() };
  projects.useProfiles(() => new Map([['p', platform]]));
  for (const k of ['pulls', 'review_batch', 'review_ended', 'review_reruns', 'review_stacks'] as const) delete state[k];
  COMP.db.delete(eventsTable).run();
  spyOn(t3, 'startThread').mockResolvedValue(['T_REV1', '']);
  q = holdReviews();
});

const entries = () => state.review_batch?.prs ?? [];
const stepsOf = (id: string): string[] =>
  COMP.db
    .select()
    .from(eventsTable)
    .where(eq(eventsTable.task, id))
    .orderBy(asc(eventsTable.id))
    .all()
    .map((e) => (JSON.parse(e.detail ?? '{}') as { step: string }).step);

describe('a request from each source', () => {
  test('the owner in chat: one job, keyed by the request, recorded as asked and taken', async () => {
    const asked = await reviews.request({ pr: PR, by: null, via: 'chat', origin: origin(), approvedBy: null });
    expect(asked.decision.kind).not.toBe('refuse');
    expect(q.held.map((h) => h.opts.jobId)).toEqual([asked.id]);
    expect(entries().map((e) => [e.id, e.state, e.via, e.job])).toEqual([
      [`${REPO}#5922`, 'requested', 'chat', asked.id],
    ]);
    expect(stepsOf(asked.id)).toEqual(['requested', 'gated']);
  });

  test('the hub button: the same job, asked as the hub', async () => {
    const asked = await reviews.request({ pr: PR, by: null, via: 'hub' });
    expect(reviews.problemOf(asked)).toBe('');
    expect(entries().map((e) => [e.state, e.via])).toEqual([['requested', 'hub']]);
    expect(q.held).toHaveLength(1);
  });

  test('the agent own review item: the same job, asked as the agent', async () => {
    const asked = await reviews.request({ pr: PR, by: null, via: 'agent', origin: origin(), approvedBy: null });
    expect(reviews.problemOf(asked)).toBe('');
    expect(entries().map((e) => [e.state, e.via])).toEqual([['requested', 'agent']]);
  });

  test('a Docket hand-over: the same job, naming the hand-over it answers', async () => {
    const asked = await reviews.request({ pr: PR, by: null, via: 'docket', handover: 'card-1' });
    expect(reviews.problemOf(asked)).toBe('');
    expect(entries().map((e) => [e.state, e.via, e.handover])).toEqual([['requested', 'docket', 'card-1']]);
  });

  test('a colleague: asked for the owner by them, and a second ask follows the first', async () => {
    setSettings({ github_people: [{ github: 'sam-example', slack: 'U_SAM' }] });
    const first = await reviews.request({
      pr: PR,
      by: 'U_SAM',
      via: 'chat',
      origin: origin('U_SAM'),
      approvedBy: null,
    });
    expect(first.decision.kind).not.toBe('refuse');
    const second = await reviews.request({
      pr: PR,
      by: 'U_SAM',
      via: 'chat',
      origin: origin('U_SAM'),
      approvedBy: null,
    });
    expect(second.decision).toEqual({ kind: 'queue', mode: 'follow' });
    expect(q.held).toHaveLength(1);
    expect(entries()).toHaveLength(1);
  });

  test('the gate turns every source down the same way, with its reason told and recorded', async () => {
    setSettings({ reviews: false });
    for (const [via, by] of [
      ['hub', null],
      ['chat', 'U_SAM'],
    ] as const) {
      const asked = await reviews.request({ pr: PR, by, via, origin: by ? origin(by) : null, approvedBy: null });
      expect(asked.decision).toMatchObject({ kind: 'refuse', why: 'reviews_off' });
      expect(reviews.problemOf(asked)).toBe('Reviews are turned off right now.');
      expect(stepsOf(asked.id)).toEqual(['requested', 'gated']);
    }
    expect(q.held).toHaveLength(0);
    expect(entries()).toHaveLength(0);
  });

  test('the owner asking for a review already going is told, and no second job is queued', async () => {
    const first = await reviews.request({ pr: PR, by: null, via: 'chat', origin: origin(), approvedBy: null });
    const again = await reviews.request({ pr: PR, by: null, via: 'hub' });
    expect(again.decision).toMatchObject({ kind: 'refuse', why: 'already_going' });
    expect(reviews.problemOf(again)).toContain('already being reviewed');
    expect(q.held.map((h) => h.opts.jobId)).toEqual([first.id]);
  });
});
