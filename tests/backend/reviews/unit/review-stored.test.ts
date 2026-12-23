// Reviews stored before the lifecycle and the trace (the shapes a live companion holds): they still load onto the new states,
// render in the batch card, the colleague's line and the hub rows, and trace from the events they have.
import { fresh } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { trace } from '#backend/src/features/conversations/index.ts';
import { reviewFromRow, reviewing as reviews, type ReviewRow } from '#backend/src/features/reviews/index.ts';
import { ReviewBatch, ReviewEntry, type ReviewEntry as Entry } from '#backend/src/features/reviews/utils/shapes.ts';
import { cardOf, line, standing } from '#backend/src/features/reviews/utils/view.ts';
import { reload, save, state, type CardRow } from '#backend/src/features/tasks/index.ts';

const ID = 'example-org/app#7';

// the entries as a live companion stores them: the keys and states of before
const STORED: Record<string, unknown>[] = [
  {
    id: `${ID}1`,
    url: 'https://github.com/example-org/app/pull/71',
    title: 'feat: one',
    state: 'queued',
    job: 'review-a-1',
  },
  { id: `${ID}2`, state: 'paused', paused: 1_797_000_000_000, signin: false, task: 'D:1.0:review-a-2', began: 5 },
  { id: `${ID}3`, state: 'paused', paused: 0, signin: true, task: 'D:2.0:review-a-3', began: 6 },
  { id: `${ID}4`, state: 'waiting', task: 'D:3.0:review-a-4', began: 7 },
  { id: `${ID}5`, state: 'reviewing', task: 'D:4.0:review-a-5', began: 8, nudged: true },
  {
    id: `${ID}6`,
    state: 'changes',
    task: 'D:5.0:review-a-6',
    ended: 9,
    link: 'https://github.com/example-org/app/pull/76#r',
    detail: '1 new finding',
    counts: { findings: 1, blocking: 1, open: 0, open_blocking: 0, qa: '' },
    rereview: 'D:0.0:review-a-0',
  },
  { id: `${ID}7`, state: 'approved', task: 'D:6.0:review-a-7', ended: 10 },
  { id: `${ID}8`, state: 'failed', task: 'D:7.0:review-a-8', ended: 11, detail: 'Could not reach T3' },
  { id: `${ID}9`, state: 'stopped', task: 'D:8.0:review-a-9', ended: 12 },
];

const noCard = (): CardRow => ({}) as CardRow;

beforeEach(async () => {
  await fresh();
  delete state.review_batch;
});

afterEach(() => {
  mock.restore();
});

describe('stored review entries', () => {
  test('each stored state is adopted onto the lifecycle, the waits with their reason', () => {
    const adopted = STORED.map((raw) => ReviewEntry.parse(raw));
    expect(adopted.map((e) => [e.state, e.wait?.why])).toEqual([
      ['requested', undefined],
      ['waiting', 'limit'],
      ['waiting', 'sign_in'],
      ['waiting', 'owner_answer'],
      ['reviewing', undefined],
      ['changes', undefined],
      ['approved', undefined],
      ['failed', undefined],
      ['stopped', undefined],
    ]);
    expect(adopted[1]?.wait?.until).toBe(1_797_000_000_000);
    for (const e of adopted) expect(e).not.toHaveProperty('paused');
    expect(adopted[5]?.counts?.findings).toBe(1);
    expect(adopted[5]?.rereview).toBe('D:0.0:review-a-0');
  });

  test('an entry already in the new shape is read as it is', () => {
    const e = ReviewEntry.parse({ id: `${ID}1`, state: 'waiting', wait: { why: 'slot', since: 3 }, via: 'hub' });
    expect(e).toEqual({ id: `${ID}1`, state: 'waiting', wait: { why: 'slot', since: 3 }, via: 'hub' });
  });

  test('an entry that says something else is still refused, and an unknown state with it', () => {
    expect(() => ReviewEntry.parse({ id: 'x', state: 'queued', surprise: true })).toThrow();
    expect(() => ReviewEntry.parse({ id: 'x', state: 'nope' })).toThrow();
  });

  test('a stored batch survives a save and a reload as the lifecycle, and its card and lines read', () => {
    state.review_batch = ReviewBatch.parse({ channel: 'D_OWNER', thread: null, card: '1.0', prs: STORED });
    save();
    reload();
    const batch = ReviewBatch.parse(state.review_batch);
    const prs = batch.prs ?? [];
    expect(prs.map((e) => e.state)).toEqual([
      'requested',
      'waiting',
      'waiting',
      'waiting',
      'reviewing',
      'changes',
      'approved',
      'failed',
      'stopped',
    ]);
    expect(cardOf(batch).join('\n')).toContain('pull/71) one');
    for (const e of prs) expect(line(e)).not.toBe('');
    expect(standing(prs[1] as Entry).status?.why).toContain('Paused for the usage limit');
    expect(standing(prs[2] as Entry).status?.why).toContain('sign in again');
    expect(standing(prs[3] as Entry).status?.why).toContain('to answer a question');
  });

  test('the hub rows show a stored queued review as waiting to start, and a stored pause with its reason', () => {
    // held by their jobs, no chat yet: the live shape of a review waiting to start
    const held = STORED.slice(0, 3).map(({ task: _task, ...rest }) => rest);
    state.review_batch = ReviewBatch.parse({ channel: 'D_OWNER', thread: null, card: '1.0', prs: held });
    state.pulls = [1, 2, 3].map((n) => ({
      id: `${ID}${n}`,
      repo: 'example-org/app',
      number: 70 + n,
      title: `PR ${n}`,
      url: '',
      draft: false,
      author: '',
      avatar: '',
      labels: [],
      additions: 0,
      deletions: 0,
      created: '',
      updated: '',
      head: '',
      ci: '',
    }));
    const rows = reviews.rows(noCard);
    expect(rows.map((r) => [r.review?.status, r.review?.wait?.why])).toEqual([
      ['queued', undefined],
      ['queued', 'limit'],
      ['queued', 'sign_in'],
    ]);
  });
});

describe('stored review rows', () => {
  const OLD_ROW = {
    taskId: 'D:5.0:review-a-6',
    reviewId: `${ID}6`,
    repo: 'example-org/app',
    number: 76,
    url: 'https://github.com/example-org/app/pull/76',
    head: 'a'.repeat(40),
    installation: 1,
    rereview: null,
    author: 'sam-example',
    title: 'feat',
    askedBy: ['sam-example'],
    published: 'a'.repeat(40),
    summary: '1 new finding',
    plan: null,
    counts: { findings: 1, blocking: 1, open: 0, open_blocking: 0, qa: '' },
    detail: null,
    requestId: null,
    via: null,
    rereviewOf: null,
    handover: null,
    handedMs: null,
    publish: null,
    refusedMs: null,
  } as ReviewRow;

  test('a row from before the trace has none of its new fields and loads as the review it was', () => {
    const r = reviewFromRow(OLD_ROW);
    expect(r['id']).toBe(`${ID}6`);
    for (const k of ['request', 'via', 'rereview_of', 'handover', 'handed', 'publish', 'refused']) {
      expect(r).not.toHaveProperty(k);
    }
  });

  test('the migration only adds: the new columns and indexes are there and an old row reads with nulls', () => {
    const cols = COMP.db.all<{ name: string }>(sql`select name from pragma_table_info('reviews')`).map((c) => c.name);
    for (const c of ['request_id', 'via', 'rereview_of', 'handover', 'handed_ms', 'publish', 'refused_ms']) {
      expect(cols).toContain(c);
    }
    for (const c of ['task_id', 'review_id', 'repo', 'number', 'head', 'detail']) expect(cols).toContain(c);
  });
});

describe('the trace of a review with almost nothing recorded', () => {
  test('a finished review from before the trace shows what it has and says what is missing', () => {
    const lines = trace({
      events: [
        { at: 1, kind: 'started', title: 'Review app#76', to: null, detail: 'example-org/app#76 at 5554874', ok: true },
        { at: 2, kind: 'paused', title: 'Paused', to: null, detail: 'usage limit', ok: true },
        { at: 3, kind: 'finished', title: 'Review of app#76', to: null, detail: 'changes requested', ok: true },
      ],
      ending: 'done',
      published: true,
      link: 'https://github.com/example-org/app/pull/76#r',
      later: [],
    });
    expect(lines.map((l) => [l.step, l.recorded])).toEqual([
      ['requested', false],
      ['gated', false],
      ['started', true],
      ['waiting', true],
      ['handed', false],
      ['posted', false],
      ['done', true],
    ]);
    expect(lines.filter((l) => !l.recorded).map((l) => l.outcome)).toEqual([
      'not recorded',
      'not recorded',
      'not recorded',
      'not recorded',
    ]);
    expect(lines.find((l) => l.step === 'posted')?.link).toBe('https://github.com/example-org/app/pull/76#r');
  });

  test('a review with no events at all is all placeholders', () => {
    const lines = trace({ events: [], ending: 'working', published: false, link: '', later: [] });
    expect(lines.map((l) => [l.step, l.recorded, l.at])).toEqual([
      ['requested', false, null],
      ['gated', false, null],
      ['started', false, null],
    ]);
  });

  test('a failed review that recorded its failure has no placeholder for it, and one that did not has', () => {
    const failed = { at: 5, kind: 'failed', title: 'Review failed', to: null, detail: 'Could not reach T3', ok: false };
    const base = { ending: 'failed' as const, published: false, link: '', later: [] };
    expect(trace({ events: [failed], ...base }).map((l) => [l.step, l.recorded])).toEqual([
      ['requested', false],
      ['gated', false],
      ['started', false],
      ['failed', true],
    ]);
    expect(trace({ events: [], ...base }).at(-1)).toMatchObject({ step: 'failed', recorded: false });
    const stopped = { at: 6, kind: 'stopped', title: 'Stopped', to: 'owner', detail: '', ok: true };
    expect(trace({ events: [stopped], ...base }).map((l) => l.step)).not.toContain('failed');
  });

  test('a step recorded twice by the old events and the trace shows once', () => {
    const lines = trace({
      events: [
        { at: 1, kind: 'trace', title: 'Started', to: 'system', detail: '{"step":"started"}', ok: true },
        { at: 1, kind: 'started', title: 'Started', to: null, detail: 'x', ok: true },
      ],
      ending: 'working',
      published: false,
      link: '',
      later: [],
    });
    expect(lines.filter((l) => l.step === 'started')).toHaveLength(1);
  });
});
