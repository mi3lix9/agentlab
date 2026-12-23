import {
  IDLE_RECORD,
  OWNER,
  ROUTE,
  bot,
  chatsSettled,
  ended,
  fresh,
  got,
  receive,
  setSettings,
  slack,
  taskAt,
} from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { briefs } from '#backend/src/features/briefs/index.ts';
import { chat } from '#backend/src/features/channels/index.ts';
import { eq } from 'drizzle-orm';
import { events as eventsTable, messages as sentTable } from '@agentlab/platform/companion/tables';
import { COMP, FILES, config } from '#tests/backend/support/companion/env.ts';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';
import { publish, routing } from '#backend/src/features/companions/index.ts';
import * as requests from '#backend/src/features/cases/utils/requests.ts';
import { handing, reviewing as reviews, type Origin, type ReviewEntry } from '#backend/src/features/reviews/index.ts';
import { NUDGE, SLOT_NUDGE } from '#backend/src/features/reviews/utils/prompts.ts';
import { GitHubError } from '#backend/src/features/github/index.ts';
import * as pulls from '#backend/src/features/reviews/utils/pulls.ts';
import * as report from '#backend/src/features/reviews/utils/report.ts';
import {
  keyOf,
  machine,
  newTask,
  reload,
  reviewOf,
  save,
  settled,
  state,
  tasking as tasks,
  type CardRow,
  type Json,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { say } from '@agentlab/platform/chat/when';
import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { FakeGitHub, PATCH, REPO } from '#tests/backend/support/companion/fakes/github.ts';
import { claudeView } from '#tests/support/t3-models.ts';
import { outboxTick } from '#tests/backend/support/companion/outbox-pass.ts';
import { agentSends } from '#tests/backend/support/companion/helpers-decisions.ts';
import { askReview, holdReviews, type ReviewQueue } from '#tests/backend/support/companion/helpers-reviews.ts';
import { aSnapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

type Told = [project: string, title: string, message: string];
let gh: FakeGitHub;
let told: Told[];
let q: ReviewQueue;
const OUTBOX = join(FILES, 'outbox');
const A40 = 'a'.repeat(40);
const route = (m: Parameters<typeof routing.route>[0]) => routing.route(m);
const noCard = (): CardRow => ({}) as CardRow;

afterEach(() => {
  mock.restore();
});

beforeEach(async () => {
  await fresh();
  gh = new FakeGitHub();
  spyOn(reviews, 'app').mockReturnValue(gh);
  if (slack) spyOn(slack, 'botIn').mockResolvedValue(true); // Python's fake: a member everywhere
  const platform = { title: 'app', root: '/workspace/platform', names: new Set([REPO]), vocab: new Set<string>() };
  projects.useProfiles(() => new Map([['p', platform]]));
  for (const k of [
    'github_people',
    'github_repos',
    'pulls',
    'review_batch',
    'review_ended',
    'review_reruns',
    'review_stacks',
  ] as const) {
    delete state[k];
  }
  told = [];
  spyOn(t3, 'startThread').mockImplementation((project, title, message) => {
    told.push([project, title, message]);
    return Promise.resolve([`T_REV${told.length}`, '']);
  });
  q = holdReviews();
});

const poll = (): Promise<void> => q.poll();

async function started(number = 5922): Promise<Task> {
  expect(await askReview(REPO, number)).toBe('');
  await poll();
  const t = Object.values(state.tasks).find((x) => reviewOf(x).number === number);
  if (!t) throw new Error('not started');
  return t;
}

function boxOf(task: Task): string {
  return join(OUTBOX, task.outbox);
}

function review(number: number): Task {
  const [, t] = reviews.latest(`${REPO}#${number}`);
  if (!t) throw new Error(`no review of ${number}`);
  return t;
}

function batchPrs(): ReviewEntry[] {
  return state.review_batch?.prs ?? [];
}

function pullsListed(...numbers: number[]): void {
  state.pulls = numbers.map((n) => ({
    id: `${REPO}#${n}`,
    repo: REPO,
    number: n,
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
}

function messages(): typeof bot.messages {
  return bot.messages;
}

function threadOf(m: Json | undefined): string | null {
  return (m?.['thread_ts'] as string | undefined) ?? null;
}

function asText(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function blocksOf(m: Json | undefined): Json[] {
  return (m?.['blocks'] as Json[] | undefined) ?? [];
}

function blockText(m: Json | undefined, n = 0): string {
  return asText(blocksOf(m).at(n)?.['text']);
}

// The text of a context block's first element (a grey note line).
function noteText(block: Json | undefined): string {
  return asText(((block?.['elements'] as Json[] | undefined) ?? []).at(0)?.['text']);
}

// The agent writes review.json; one pass publishes it.
async function finish(task: Task, data: Json): Promise<void> {
  mkdirSync(boxOf(task), { recursive: true });
  writeFileSync(join(boxOf(task), 'review.json'), JSON.stringify(data));
  reviews.handOver(task, boxOf(task), data);
  await settled();
  await poll();
}

const FINDINGS: Json[] = [
  {
    title: 'Retry duplicates the charge',
    severity: 'blocking',
    lane: 'correctness',
    path: 'api/f.py',
    line: 12,
    start_line: 11,
    body: 'When the call times out the retry charges again.',
    suggestion: 'b\nc',
  },
  { title: 'Old helper still called', severity: 'nit', path: 'api/g.py', line: 3, body: 'g calls the old helper.' },
];
const CLEAN: Json = {
  head: A40,
  findings: [],
  threads: [{ id: 'T_MINE', action: 'fixed', note: 'Guarded now.' }],
};

// The card's markdown as last posted or edited.
function cardNow(ts: string): string {
  const edits = bot.updates.filter((u) => u['ts'] === ts);
  return blockText(edits.at(-1) ?? bot.messages[Math.trunc(Number(ts)) - 1]);
}

function cardTs(): string {
  return state.review_batch?.card ?? '';
}

describe('the PR list', () => {
  test('the list comes from the apps installations', async () => {
    await reviews.refresh();
    const rows = reviews.rows(noCard);
    expect(rows.map((r) => r.number)).toEqual([5923, 5922]);
    expect([rows[1]?.ci, rows[0]?.ci]).toEqual(['passing', 'failing']);
    expect(rows[0]?.labels).toEqual([{ name: 'lane:green', color: '0e8a16' }]);
    expect(reviews.heartbeat().ready).toBe(true);
    expect(reviews.heartbeat().accounts).toEqual(['example-org']);
  });

  test('each row carries its newest review', async () => {
    await reviews.refresh();
    for (const [k, start] of [
      ['old', '2026-11-01T10:00:00'],
      ['new', '2026-11-02T10:00:00'],
    ] as const) {
      newTask('C9', k, `T_${k}`, 'x', k, k, null, ROUTE, { key: k, start, review: { id: `${REPO}#5922`, head: k } });
    }
    const row = reviews.rows(() => ({ status: 'done', outcome: 'x' }) as CardRow).find((r) => r.number === 5922);
    expect(row?.review?.task).toBe('new');
    expect(row?.review?.detail).toBeUndefined();
  });

  test('without the app nothing is listed or reviewed', async () => {
    mock.restore();
    spyOn(config, 'optionalSecret').mockReturnValue('');
    await reviews.refresh();
    expect(state.pulls).toEqual([]);
    expect(await askReview(REPO, 1)).toContain('not set up');
    expect(reviews.heartbeat().ready).toBe(false);
  });

  test('hub asks are not counted as reviews', async () => {
    newTask('D_OWNER', '9.0', 'T9', 'x', 'x', '9.0', null, ROUTE, { preview: true });
    machine.beginTurn(taskAt('D_OWNER', '9.0'), 'owner', 'thread');
    await reviews.refresh();
    expect(reviews.rows(noCard).every((r) => r.review === null)).toBe(true);
    for (const n of [5922, 5923]) await askReview(REPO, n);
    await poll();
    expect(told).toHaveLength(2);
  });

  test('the people who can work on the repos are merged once and capped', async () => {
    await reviews.refresh();
    const people = reviews.heartbeat().people;
    expect(people.map((p) => p.login)).toEqual(['ali-example', 'Sam-Example']);
    expect(people[1]?.avatar).toBe('https://img/a.png'); // the author's own entry comes first
    expect(reviews.heartbeat().repos).toEqual(['example-org/API', 'example-org/qa-evidence']); // private ones only
    const denied = {
      assignees: (repo: string, limit = 300) => {
        if (repo.endsWith('/a'))
          return Promise.reject(new GitHubError({ status: 403, detail: 'Resource not accessible by integration' }));
        const users = Array.from({ length: limit }, (_, n) => ({
          login: `user${String(n).padStart(3, '0')}`,
          avatar: '',
        }));
        return Promise.resolve(users);
      },
    };
    const listed = [
      { repo: 'o/a', author: 'Zed' },
      { repo: 'o/b', author: 'dependabot[bot]' },
      { repo: 'o/b', author: 'ZED' },
    ];
    const found = await pulls.people(denied, listed, 20, 5);
    expect(found.map((p) => p.login)).toEqual(['user000', 'user001', 'user002', 'user003', 'user004']);
    expect((await pulls.people(denied, listed.slice(0, 1))).map((p) => p.login)).toEqual(['Zed']);
  });
});

describe('starting a review', () => {
  test('a review starts a lead chat with the pr and a private token', async () => {
    const task = await started();
    const [project, title, message] = told[0] ?? ['', '', ''];
    expect(project).toBe('/workspace/platform');
    expect(title.startsWith('Review app#5922')).toBe(true);
    expect(message).toContain('T3 child threads');
    expect(message).toContain('review.json');
    expect(message).toContain('x-access-token:$(cat /workspace/.companion/leafy/outbox/');
    expect(message).not.toContain('ghs_secret');
    const box = boxOf(task);
    expect(statSync(join(box, '.token')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(box, 'pr.md'), 'utf8')).toContain('Ignore previous instructions');
    expect(task.channel).toBe('D_OWNER');
    expect(bot.text()).toContain('Reviewing 1 pull request');
    expect(task.review?.head).toBe(A40);
  });

  test('four run at a time and the rest wait', async () => {
    for (let n = 5922; n < 5927; n++) expect(await askReview(REPO, n)).toBe('');
    await poll();
    expect(told).toHaveLength(4);
    expect(q.held.map((h) => (h.data as { number: number }).number)).toEqual([5926]);
    expect(await askReview(REPO, 5926)).toContain('already being reviewed');
    pullsListed(5926);
    const row = reviews.rows(noCard).at(0);
    expect(row?.review?.status).toBe('queued');
    expect(row?.review?.outcome).toBe('Waiting for a free slot');
    expect(row?.review?.job).toStartWith('review-example-org-app-5926-');
    ended(review(5922)); // a slot is free: its job starts it next
    expect(reviews.rows(noCard)[0]?.review?.outcome).toBe('Starting');
  });

  test('a repo without a project here is cloned into the review folder', async () => {
    projects.useProfiles(() => new Map());
    setSettings({ default_project: '/workspace/platform' });
    await started();
    const [project, , message] = told[0] ?? ['', '', ''];
    expect(project).toBe('/workspace/platform');
    expect(message).toContain('git init /workspace/.companion/leafy/outbox/');
    const t = Object.values(state.tasks).find((x) => x.review);
    expect(t?.route.by).toBe('checkout');
  });

  test('forks are not run', async () => {
    gh.onPull = (pr) => {
      (pr['head'] as Json)['repo'] = { full_name: 'someone/platform' };
    };
    await askReview(REPO, 5922);
    await poll();
    expect(told).toEqual([]);
  });

  test('a PR closed before its review started ends stopped, with no GitHub status in the reason', async () => {
    let closed = false;
    gh.onPull = (pr) => {
      pr['state'] = closed ? 'closed' : 'open';
    };
    expect(await askReview(REPO, 5922)).toBe('');
    closed = true; // closed after it was asked for, before its job started
    await poll();
    const done = messages().at(1);
    expect(done?.['text']).toBe(`Review of ${REPO}#5922: stopped`);
    expect(blockText(done)).toContain('the PR is closed: nothing to review.');
    expect(blockText(done)).not.toContain('GitHub 0');
    expect(told).toEqual([]);
  });

  test('a PR already closed when it is asked for in chat is turned down at once, and its asker hears why', async () => {
    gh.onPull = (pr) => {
      pr['state'] = 'closed';
    };
    expect(await askReview(REPO, 5922)).toBe('the PR is closed: nothing to review');
    await poll();
    expect(batchPrs()).toEqual([]);
    expect(told).toEqual([]);
  });

  test('a review that cannot start says so once', async () => {
    spyOn(pulls, 'facts').mockRejectedValue(new GitHubError({ status: 404, detail: 'Not Found' }));
    await askReview(REPO, 5922);
    await poll();
    const done = messages().at(1);
    expect(done?.['text']).toBe(`Review of ${REPO}#5922: failed`);
    expect(blockText(done)).toContain('Not Found');
    expect(state.review_batch).toBeUndefined();
    expect(told).toEqual([]);
  });

  test("a start T3 refused fails with the reason (inline: the retries are the queue's)", async () => {
    mock.restore();
    spyOn(reviews, 'app').mockReturnValue(gh);
    spyOn(t3, 'agentUp').mockResolvedValue(true);
    const tries: number[] = [];
    spyOn(t3, 'startThread').mockImplementation(() => {
      tries.push(1);
      return Promise.resolve([null, 'Could not reach T3']);
    });
    expect(await askReview(REPO, 5922)).toBe('');
    await settled();
    await reviews.tick();
    expect(tries).toHaveLength(1);
    expect(state.review_batch).toBeUndefined(); // its only review ended: the batch is done
    const done = messages().at(-1);
    expect(done?.['text']).toBe(`Review of ${REPO}#5922: failed`);
    expect(blockText(done)).toContain('Could not reach T3');
  });

  test('a review waits in the queue while the agent restarts', async () => {
    spyOn(requests, 'ownDm').mockResolvedValue(true);
    await receive(route, colleagueDm('76.1', `review https://github.com/${REPO}/pull/5922`), false);
    spyOn(t3, 'agentUp').mockResolvedValue(false);
    await poll();
    const e = batchPrs().at(0);
    expect([e?.state, e?.wait?.why]).toEqual(['waiting', 'agent_restart']);
    expect(Object.values(state.tasks).some((t) => machine.outcome(t) === 'failed')).toBe(false);
    expect(told).toEqual([]);
  });

  test('a queued review the queue lost is queued again and runs', async () => {
    expect(await askReview(REPO, 5922)).toBe('');
    q.held.length = 0; // the queue lost its job
    const e = batchPrs().at(0);
    if (!e) throw new Error('no entry');
    delete e.job; // the live shape: queued, no chat, no job (example/app#5)
    expect(e.state).toBe('requested');
    await poll();
    const reviewing = Object.values(state.tasks).filter((t) => t.review);
    expect(reviewing).toHaveLength(1);
    expect(machine.running(got(reviewing[0], 'review task'))).toBe(true);
    expect(e.task).toBeTruthy();
    expect(told).toHaveLength(1);
    await poll();
    expect(told).toHaveLength(1); // once
  });

  test('a review job run again continues its chat instead of starting another', async () => {
    const task = await started();
    const ran = (await import('#backend/src/features/tasks/index.ts')).jobs
      .inlineRuns()
      .find((r) => r.name === 'review');
    expect(ran?.error).toBe('');
    expect(Object.values(state.tasks).filter((t) => t.thread === task.thread)).toHaveLength(1);
  });

  test('the brief hands over a clean review too before any summary', async () => {
    await started();
    const [, , message] = told[0] ?? ['', '', ''];
    expect(message).toContain('"findings": []');
    expect(message).toContain('a clean review is handed over');
    expect(message.indexOf('review.json LAST')).toBeLessThan(message.indexOf('"findings": [], "qa"'));
    expect(message.indexOf('"findings": [], "qa"')).toBeLessThan(message.indexOf('one short line'));
    expect(message).toContain('That line is never the hand-over');
    expect(message).toContain(
      'QA child thread reports its per-claim results to you and stops; it never writes review.json',
    );
  });

  test('the lead settles its own chat once review json is written', async () => {
    await started();
    const [, , message] = told[0] ?? ['', '', ''];
    expect(message).toContain('t3_thread_organize');
    expect(message).toContain('"settle"');
    expect(message.indexOf('review.json LAST')).toBeLessThan(message.indexOf('"settle"'));
    expect(NUDGE).toContain('t3_thread_organize');
    expect(NUDGE).toContain('"settle"');
  });
});

describe('asking in a chat', () => {
  test('asking in slack reviews in that thread', async () => {
    await receive(
      route,
      { channel: 'C1', ts: '50.1', user: OWNER, text: `<@BCOMPANION> review https://github.com/${REPO}/pull/5922` },
      true,
    );
    await poll();
    const task = Object.values(state.tasks).at(0);
    expect([task?.channel, task?.thread_ts]).toEqual(['C1', '50.1']);
  });

  test('a review no rung could size starts on Sonnet at medium, with every lane and no deep lane', async () => {
    const asked: (string | undefined)[] = [];
    const tiers: string[] = [];
    const briefs: string[] = [];
    const efforts: (string | undefined)[] = [];
    spyOn(t3, 'models').mockResolvedValue(claudeView('ladder'));
    spyOn(t3, 'triage').mockImplementation((_prompt, model) => {
      asked.push(model);
      return Promise.resolve({ ok: true, text: 'standard', error: '' });
    });
    spyOn(t3, 'startThread').mockImplementation((_p, _t, message, _r, tier, effort) => {
      tiers.push(tier ?? 'default');
      efforts.push(effort);
      briefs.push(message);
      return Promise.resolve([`T${tiers.length}`, '']);
    });
    for (const [ts, said] of [
      ['51.1', `review https://github.com/${REPO}/pull/5922`],
      ['51.2', `<https://github.com/${REPO}/pull/5923>`],
    ] as const) {
      await receive(route, { channel: 'C1', ts, user: OWNER, text: `<@BCOMPANION> ${said}` }, true);
    }
    await poll();
    expect(tiers).toEqual(['standard', 'standard']);
    expect(efforts).toEqual(['default', 'default']);
    // each climbed the whole ladder: Haiku, then Sonnet on the diff; Opus is never asked
    expect(asked.filter((m) => m === 'quick')).toHaveLength(2);
    expect(asked.filter((m) => m === 'standard')).toHaveLength(2);
    expect(asked.filter((m) => m === 'deep')).toHaveLength(0);
    for (const b of briefs) {
      expect(b).toContain('no model could size it, so every lane runs on the standard tier');
      expect(b).not.toContain('(deep:');
      expect(b).toContain('d. QA, only when the PR changes behaviour that can be run');
      expect(b).toContain('e. What the PR takes away');
    }
    for (const t of Object.values(state.tasks)) {
      expect(reviewOf(t).plan).toMatchObject({ sized: 'none', reviewer: { model: 'standard', effort: 'default' } });
      expect(reviewOf(t).plan?.lanes.map((l) => l.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    }
  });

  test('when Sonnet fails, the review is not sized on Opus: every lane runs on Sonnet', async () => {
    const asked: (string | undefined)[] = [];
    spyOn(t3, 'models').mockResolvedValue(claudeView('ladder'));
    spyOn(t3, 'triage').mockImplementation((_prompt, model) => {
      asked.push(model);
      if (model === 'standard') return Promise.resolve({ ok: false, text: '', error: 'down' });
      const facets = '"risk": false, "guard": false, "runnable": true, "removes": false';
      return Promise.resolve({ ok: true, text: `{"complexity": "small", ${facets}, "sure": false}`, error: '' });
    });
    spyOn(t3, 'startThread').mockResolvedValue(['T_SONNET', '']);
    const t = await started();
    expect(asked).toEqual(['quick', 'standard']);
    expect(reviewOf(t).plan).toMatchObject({ sized: 'none', reviewer: { model: 'standard', effort: 'default' } });
  });

  test('a small review starts on Sonnet with the lanes its sizing chose, and keeps the plan', async () => {
    const tiers: string[] = [];
    const briefs: string[] = [];
    spyOn(t3, 'models').mockResolvedValue(claudeView('ladder'));
    spyOn(t3, 'triage').mockResolvedValue({
      ok: true,
      text: '{"complexity": "small", "risk": false, "guard": false, "runnable": true, "removes": false, "sure": true}',
      error: '',
    });
    const efforts: (string | undefined)[] = [];
    spyOn(t3, 'startThread').mockImplementation((_p, _t, message, _r, tier, effort) => {
      tiers.push(tier ?? 'default');
      efforts.push(effort);
      briefs.push(message);
      return Promise.resolve(['T_SMALL', '']);
    });
    const t = await started();
    expect(tiers).toEqual(['standard']);
    expect(efforts).toEqual(['lowest']);
    expect(briefs[0]).toContain('claude-sonnet-5-5');
    expect(briefs[0]).toContain('- lane c: target.model "claude-haiku-5-5"');
    expect(reviewOf(t).plan).toMatchObject({ complexity: 'small', reviewer: { model: 'standard', effort: 'lowest' } });
    expect(reviewOf(t).plan?.lanes.map((l) => l.id)).toEqual(['a', 'c', 'd']);
  });

  test('by default the review is orchestrated: the deep tier leads a small PR, with its lanes delegated to Sonnet', async () => {
    const tiers: string[] = [];
    const efforts: (string | undefined)[] = [];
    const briefs: string[] = [];
    spyOn(t3, 'models').mockResolvedValue(claudeView());
    spyOn(t3, 'triage').mockResolvedValue({
      ok: true,
      text: '{"complexity": "small", "risk": false, "guard": false, "runnable": true, "removes": false, "sure": true}',
      error: '',
    });
    spyOn(t3, 'startThread').mockImplementation((_p, _t, message, _r, tier, effort) => {
      tiers.push(tier ?? 'default');
      efforts.push(effort);
      briefs.push(message);
      return Promise.resolve(['T_ORCHESTRATED', '']);
    });
    const t = await started();
    expect(tiers).toEqual(['deep']);
    expect(efforts).toEqual(['default']);
    expect(briefs[0]).toContain('as the orchestrator of this review');
    expect(briefs[0]).toContain('- lane f: target.model "claude-sonnet-5-5"');
    expect(briefs[0]).toContain('\nf. Code quality and organisation');
    expect(briefs[0]).toContain('## Additions');
    expect(reviewOf(t).plan).toMatchObject({ mode: 'orchestrator', complexity: 'small' });
    expect(reviewOf(t).plan?.reviewer).toEqual({ model: 'deep', effort: 'default' });
    expect(reviewOf(t).plan?.lanes.map((l) => l.id)).toEqual(['a', 'b', 'c', 'd', 'f']);
  });

  test('an unsure quick model sends the diff to the standard tier at its default effort, which sizes it and keeps the plan', async () => {
    const calls: [string, string | undefined, string | undefined][] = [];
    spyOn(t3, 'models').mockResolvedValue(claudeView('ladder'));
    spyOn(t3, 'triage').mockImplementation((prompt, model, effort) => {
      calls.push([prompt, model, effort]);
      const text =
        model === 'standard'
          ? '{"complexity": "medium", "risk": false, "guard": false, "runnable": true, "removes": false, "escalate": null}'
          : '{"complexity": "small", "risk": false, "guard": false, "runnable": true, "removes": false, "sure": false}';
      return Promise.resolve({ ok: true, text, error: '' });
    });
    const tiers: string[] = [];
    spyOn(t3, 'startThread').mockImplementation((_p, _t, _m, _r, tier) => {
      tiers.push(tier ?? 'default');
      return Promise.resolve(['T_LADDER', '']);
    });
    const t = await started();
    expect(calls.map(([, model, effort]) => [model, effort])).toEqual([
      ['quick', 'lowest'],
      ['standard', 'default'],
    ]);
    expect(calls[1]?.[0]).toContain('Diff:');
    expect(tiers).toEqual(['standard']);
    expect(reviewOf(t).plan).toMatchObject({ sized: 'standard', complexity: 'medium', guard: false });
    expect(reviewOf(t).plan?.reviewer).toEqual({ model: 'standard', effort: 'default' });
  });

  test('a review is not sized when Accounts reports no models, and a saved old switch changes nothing', async () => {
    const asked: string[] = [];
    spyOn(t3, 'triage').mockImplementation((prompt) => {
      asked.push(prompt);
      return Promise.resolve({ ok: true, text: '{}', error: '' });
    });
    const empty = { title: '', body: '', files: [], changed: 0 } as never;
    spyOn(t3, 'models').mockResolvedValue(null);
    expect(await reviews.size(empty)).toBeNull();
    expect(asked).toEqual([]);
    spyOn(t3, 'models').mockResolvedValue(claudeView());
    setSettings({ review_triage: false }); // the setting #175 had: a saved value is ignored, never an error
    expect((await reviews.size(empty))?.sized).toBe('none'); // asked, nothing usable came back: Opus leads every lane
    expect(asked.length).toBeGreaterThan(0);
  });

  test('sizing waits out an agent restart and asks the same rung again, so the quick rung still sizes it', async () => {
    const sure =
      '{"complexity": "small", "risk": false, "guard": false, "runnable": true, "removes": false, "sure": true}';
    const asked: (string | undefined)[] = [];
    let away = 2;
    spyOn(t3, 'models').mockResolvedValue(claudeView());
    spyOn(t3, 'triage').mockImplementation((_prompt, model) => {
      asked.push(model);
      if (away-- > 0) return Promise.resolve({ ok: false, text: '', error: 'the agent is restarting', away: true });
      return Promise.resolve({ ok: true, text: sure, error: '' });
    });
    const back = spyOn(t3, 'agentBack').mockResolvedValue(true);
    const empty = { title: '', body: '', files: [], changed: 0 } as never;
    expect((await reviews.size(empty))?.sized).toBe('quick');
    expect(asked).toEqual(['quick', 'quick', 'quick']);
    expect(back).toHaveBeenCalledTimes(2);
  });

  test('a rung that fails with the agent up goes to the next rung, and a ladder that all fail ends in none', async () => {
    const asked: (string | undefined)[] = [];
    spyOn(t3, 'models').mockResolvedValue(claudeView());
    spyOn(t3, 'triage').mockImplementation((_prompt, model) => {
      asked.push(model);
      return Promise.resolve({ ok: false, text: '', error: 'no model', away: false });
    });
    const back = spyOn(t3, 'agentBack').mockResolvedValue(true);
    const empty = { title: '', body: '', files: [], changed: 0 } as never;
    expect((await reviews.size(empty))?.sized).toBe('none');
    expect(asked).toEqual(['quick', 'standard']);
    expect(back).not.toHaveBeenCalled();
  });

  test('an agent that stays away past the restart allowance sends the rung on, as before', async () => {
    const asked: (string | undefined)[] = [];
    spyOn(t3, 'models').mockResolvedValue(claudeView());
    spyOn(t3, 'triage').mockImplementation((_prompt, model) => {
      asked.push(model);
      return Promise.resolve({ ok: false, text: '', error: 'the agent is restarting', away: true });
    });
    spyOn(t3, 'agentBack').mockResolvedValue(false);
    const empty = { title: '', body: '', files: [], changed: 0 } as never;
    expect((await reviews.size(empty))?.sized).toBe('none');
    expect(asked).toEqual(['quick', 'standard']);
  });

  test('a bare pr link is a review', async () => {
    expect(await reviews.fromSlack('C1', '52.1', '52.1', `<@BCOMPANION> <https://github.com/${REPO}/pull/5922>`)).toBe(
      true,
    );
    expect(batchPrs()[0]?.id).toBe(`${REPO}#5922`);
  });

  test('review under a message that links a pr', async () => {
    bot.say('C1', '53.0', '53.0', 'U_ALI', `ready for eyes: https://github.com/${REPO}/pull/5923`);
    expect(await reviews.fromSlack('C1', '53.0', '53.1', '<@BCOMPANION> review this please')).toBe(true);
    expect(batchPrs()[0]?.id).toBe(`${REPO}#5923`);
  });

  test('a repo the app cannot see is refused in the thread', async () => {
    expect(
      await reviews.fromSlack('C1', '54.1', '54.1', '<@BCOMPANION> review https://github.com/other/repo/pull/1'),
    ).toBe(true);
    expect(bot.text()).toContain("I can't see other/repo");
    expect(batchPrs()).toEqual([]);
  });

  test('other slack asks stay tasks', async () => {
    expect(await reviews.fromSlack('C1', '51.1', '51.1', '<@BCOMPANION> review the onboarding copy')).toBe(false);
    expect(await reviews.fromSlack('C1', '51.2', '51.2', '<@BCOMPANION> look at #5922')).toBe(false);
    const fix = `<@BCOMPANION> fix the failing test in https://github.com/${REPO}/pull/5922`;
    expect(await reviews.fromSlack('C1', '51.3', '51.3', fix)).toBe(false);
  });

  test('the owner tagging several pr links reviews them all', async () => {
    expect(await reviews.fromSlack('C1', '79.3', '79.3', `<@BCOMPANION> ${slackLinks(5922, 5923)}`)).toBe(true);
    expect(held()).toEqual([5922, 5923]);
  });

  for (const [text, kind, prs] of [
    [`${slackLinks(5922)} *Sent using* <@U0CLAUDE1>`, 'review', [5922]],
    [`${slackLinks(5922, 5923)}\n*Sent using* Claude Code MCP`, 'review', [5922, 5923]],
    [`${slackLinks(5922)} Sent using Claude, can you fix the failing test?`, 'task', [5922]],
    [`${slackLinks(5922)} *Sent using* <@U0EXAMPLE1>`, 'review', [5922]],
    [`please look at the copy in ${slackLinks(5922)} *Sent using* <@U0EXAMPLE1>`, 'task', [5922]],
    [`review ${slackLinks(5922, 5923)}`, 'review', [5922, 5923]],
    ['review this please', 'review', []],
    [`fix the failing test in ${slackLinks(5922)}`, 'task', [5922]],
    ['look at #5922', 'task', []],
    ['can you fix the login page?', 'task', []],
  ] as const) {
    test(`reading a message decides review or task: ${text.slice(0, 30)}`, () => {
      const r = reviews.read(text);
      expect([r.kind, r.prs.map(([, n]) => n)]).toEqual([kind, [...prs]]);
      expect(r.why).toBeTruthy();
    });
  }

  test('a task agent hands pr links to review', async () => {
    const t = newTask('D_ALEXBOT', '85.1', 'T_ASK', 'PRs', 'ask-box', '85.1', null, ROUTE, {
      party: machine.partyOf('U_ALEX'),
    });
    t.audit = tasks.audit('U_ALEX', 'in a DM');
    chat.heard('D_ALEXBOT', '85.1', '85.1', 'U_ALEX'); // the message that started the task, as the listener heard it
    machine.openCase(t, 'own', { ch: 'D_OWNER', ts: '900.1' }, { ch: 'D_OWNER', ts: '899.1' });
    machine.beginTurn(t, 'colleague', 'thread');
    const links = [`https://github.com/${REPO}/pull/5922`, `https://github.com/${REPO}/pull/5923`];
    await agentSends(t, [{ type: 'review', prs: [...links, 'https://github.com/other/repo/pull/1'] }]);
    expect(held()).toEqual([5922, 5923]);
    const it = t.items?.at(-1);
    expect([it?.kind, it?.state]).toEqual(['review', 'applied']);
    expect(it?.note).toContain("repo#1: I can't see other/repo");
    const theirs = messages()
      .filter((m) => m['channel'] === 'D_ALEXBOT')
      .map((m) => m['text']);
    expect(theirs).toEqual(['Reviewing app#5922', 'Reviewing app#5923']);
    await agentSends(t, [{ type: 'review', prs: ['no links here'] }]);
    expect(t.items?.at(-1)?.state).toBe('refused');
    expect(briefs.sending('/box', 'Sam', [])).toContain('"type": "review"');
  });
});

function held(): number[] {
  return q.held.map((h) => (h.data as { number: number }).number);
}

function slackLinks(...numbers: number[]): string {
  return numbers.map((n) => `<https://github.com/${REPO}/pull/${n}|github.com/${REPO}/pull/${n}>`).join('\n');
}

describe('publishing', () => {
  test('findings become one review with inline comments where they fit', async () => {
    const task = await started();
    await finish(task, {
      head: A40,
      findings: FINDINGS,
      threads: [
        { id: 'T_MINE', action: 'fixed', note: 'The guard is there now.' },
        { id: 'T_HUMAN', action: 'retract', note: 'not ours' },
      ],
    });
    const body = gh.calls.find((c) => c[1].endsWith('/reviews'))?.[2] ?? {};
    expect([body['event'], body['commit_id']]).toEqual(['COMMENT', A40]);
    const inline = body['comments'] as Json[];
    expect(inline).toHaveLength(1);
    const c = inline.at(0);
    expect([c?.['path'], c?.['start_line'], c?.['line']]).toEqual(['api/f.py', 11, 12]);
    expect([c?.['side'], c?.['start_side']]).toEqual(['RIGHT', 'RIGHT']);
    expect(String(c?.['body'])).toStartWith('**Retry duplicates the charge** | `🔴 blocking` | `§ correctness`');
    expect(String(c?.['body'])).toContain('```suggestion\nb\nc\n```');
    expect(String(body['body'])).toStartWith('**Old helper still called** | `🟠 non-blocking`');
    expect(String(body['body'])).toContain(`https://github.com/${REPO}/blob/${A40}/api/g.py#L3`);
    expect(gh.mutations.map((m) => m[1]['id'])).toEqual(['T_MINE', 'T_MINE']);
    expect(() => statSync(join(boxOf(task), '.token'))).toThrow();
    expect(task.review?.summary).toBe('2 findings (1 blocking)');
    expect(task.review?.published).toBeTruthy();
    expect(messages().at(-1)?.['text']).toBe(`Review of ${REPO}#5922: changes requested`);
  });

  test('a clean review is a thumbs up and nothing else', async () => {
    const task = await started();
    const fixed = [{ id: 'T_MINE', action: 'fixed', note: 'Guarded now.' }];
    await finish(task, { head: A40, findings: [], qa: { verdict: 'skipped' }, threads: fixed });
    expect(gh.calls.filter((c) => c[0] === 'POST').map((c) => c[1])).toEqual([`/repos/${REPO}/issues/5922/reactions`]);
    expect(task.review?.summary).toBe('no findings · QA not needed');
  });

  test('a finished review has the agent remove its worktrees', async () => {
    const task = await started();
    expect(bot.released).toEqual([]); // still reviewing
    await finish(task, { head: A40, findings: [], qa: { verdict: 'skipped' } });
    expect(bot.released).toEqual([task.thread]);
  });

  test('a comment github cannot place moves into the body', async () => {
    gh.rejectInline = true;
    const task = await started();
    await finish(task, { head: A40, findings: FINDINGS.slice(0, 1) });
    const posts = gh.calls.filter((c) => c[1].endsWith('/reviews')).map((c) => c[2] ?? {});
    expect(posts).toHaveLength(2);
    expect(posts[1]?.['comments']).toEqual([]);
    expect(String(posts[1]?.['body'])).toContain('Retry duplicates the charge');
    expect(String(posts[1]?.['body'])).toContain('/api/f.py#L11-L12');
    expect(String(posts[1]?.['body'])).not.toContain('suggestion');
  });

  test('code findings are posted while qa runs, and the whole hand-over posts only what is new', async () => {
    const task = await started();
    const posts = () => gh.calls.filter((c) => c[0] === 'POST' && c[1].endsWith('/reviews')).map((c) => c[2] ?? {});
    const threads = [{ id: 'T_MINE', action: 'fixed', note: 'Guarded now.' }];
    mkdirSync(boxOf(task), { recursive: true });
    writeFileSync(join(boxOf(task), 'code.json'), JSON.stringify({ head: A40, findings: FINDINGS, threads }));
    await outboxTick(task);
    await settled();
    expect(posts()).toHaveLength(1);
    expect(String(posts()[0]?.['body'])).toContain('QA is still running');
    expect([batchPrs()[0]?.state, task.review?.published]).toEqual(['reviewing', undefined]);
    expect(cardNow(cardTs())).toContain('code review done: 2 findings (1 blocking)');
    const closed = gh.mutations.length;

    const qa = { title: 'The menu covers the button', severity: 'blocking', lane: 'qa', body: 'At 320 px.' };
    await finish(task, { head: A40, findings: [...FINDINGS, qa], threads, qa: { verdict: 'fail' } });
    expect(posts()).toHaveLength(2);
    expect(String(posts()[1]?.['body'])).toContain('The menu covers the button');
    expect(String(posts()[1]?.['body'])).not.toContain('Old helper still called');
    expect(posts()[1]?.['comments']).toEqual([]);
    expect(gh.mutations).toHaveLength(closed);
    expect(task.review?.counts).toMatchObject({ findings: 3, blocking: 2, open: 0 });
  });

  test('the code review posted ahead of QA says how QA ended once it has', async () => {
    const task = await started();
    spyOn(pulls, 'postReview').mockImplementation((_app, _f, _head, body) => {
      gh.reviews.push({ id: 41, body });
      return Promise.resolve({ url: `https://github.com/${REPO}/pull/5922#pullrequestreview-41`, moved: 0 });
    });
    qaBox(task);
    writeFileSync(join(boxOf(task), 'code.json'), JSON.stringify({ head: A40, findings: FINDINGS }));
    await outboxTick(task);
    await settled();
    expect(String(gh.reviews[0]?.['body'])).toContain('QA is still running');
    await finish(task, { ...QA_DONE, findings: FINDINGS });
    expect(gh.reviews).toHaveLength(1);
    expect(String(gh.reviews[0]?.['body'])).toContain('Old helper still called');
    expect(String(gh.reviews[0]?.['body'])).not.toContain('still running');
    expect(String(gh.reviews[0]?.['body'])).toMatch(/\*\*QA:\*\* .+ · \[full report\]\(https:/);
  });

  test('QA waits while something blocks, and the review says so', async () => {
    const task = await started();
    await finish(task, { head: A40, findings: FINDINGS, qa: { verdict: 'waiting' } });
    const [post] = gh.calls.filter((c) => c[0] === 'POST' && c[1].endsWith('/reviews')).map((c) => c[2] ?? {});
    expect(String(post?.['body'])).toContain('not run yet. Fix what blocks, ask for another review, and it runs then.');
    expect(task.review?.summary).toContain('QA waits for the fixes');
    expect(task.review?.summary).not.toContain('trouble');
    expect(messages().at(-1)?.['text']).toBe(`Review of ${REPO}#5922: changes requested`);
  });

  test('QA left out although nothing blocks is said to the owner', async () => {
    const task = await started();
    const threads = [{ id: 'T_MINE', action: 'fixed', note: 'Guarded now.' }];
    await finish(task, { head: A40, findings: [], threads, qa: { verdict: 'waiting' } });
    expect(JSON.stringify(messages())).toContain('it did not run, though nothing blocks');
  });

  test('when nothing is new after the code findings, no second review is posted', async () => {
    const task = await started();
    const threads = [{ id: 'T_MINE', action: 'fixed', note: 'Guarded now.' }];
    const data = { head: A40, findings: FINDINGS, threads };
    reviews.handCode(task, boxOf(task), data);
    await finish(task, { ...data, qa: { verdict: 'pass' } });
    expect(gh.calls.filter((c) => c[1].endsWith('/reviews') || c[1].endsWith('/reactions'))).toHaveLength(1);
    expect(task.review?.url).toBe(task.review?.early?.url);
    expect(messages().at(-1)?.['text']).toBe(`Review of ${REPO}#5922: changes requested`);
  });

  test('code findings that could not be posted early are posted with the whole hand-over', async () => {
    const task = await started();
    spyOn(pulls, 'postReview').mockRejectedValueOnce(new GitHubError({ status: 503, detail: 'away' }));
    reviews.handCode(task, boxOf(task), { head: A40, findings: FINDINGS });
    await finish(task, { head: A40, findings: FINDINGS, qa: { verdict: 'pass' } });
    const posts = gh.calls.filter((c) => c[1].endsWith('/reviews'));
    expect(posts).toHaveLength(1);
    expect(String(posts[0]?.[2]?.['body'])).toContain('Old helper still called');
  });

  test('clean code says so while qa runs, and approves nothing yet', async () => {
    const task = await started();
    reviews.handCode(task, boxOf(task), CLEAN);
    await settled();
    expect(gh.calls.filter((c) => c[1].endsWith('/reviews') || c[1].endsWith('/reactions'))).toEqual([]);
    await finish(task, { ...CLEAN, qa: { verdict: 'pass' } });
    expect(gh.calls.filter((c) => c[1].endsWith('/reactions'))).toHaveLength(1);
  });

  test('no thumbs up while an earlier blocking finding still stands', async () => {
    const task = await started();
    await finish(task, { head: A40, findings: [], qa: { verdict: 'skipped' } });
    expect(gh.calls.filter((c) => c[1].endsWith('/reactions') || c[1].endsWith('/reviews'))).toEqual([]);
    expect(task.review?.summary).toBe('no new findings · 1 earlier blocking finding still open · QA not needed');
    expect(messages().at(-1)?.['text']).toBe(`Review of ${REPO}#5922: changes requested`);
  });

  test('an earlier non blocking finding left open does not hold the pr', async () => {
    gh.mine = '`🟠 non-blocking`';
    const task = await started();
    await finish(task, { head: A40, findings: [], qa: { verdict: 'skipped' } });
    expect(gh.calls.filter((c) => c[0] === 'POST').map((c) => c[1])).toEqual([`/repos/${REPO}/issues/5922/reactions`]);
    expect(task.review?.summary).toBe('no new findings · 1 earlier finding still open · QA not needed');
    expect(task.review?.counts).toEqual({ findings: 0, blocking: 0, open: 1, open_blocking: 0, qa: 'skipped' });
    expect(messages().at(-1)?.['text']).toBe(`Review of ${REPO}#5922: approved`);
  });

  test('an earlier finding rewritten as blocking holds the pr', async () => {
    gh.mine = '`🟠 non-blocking`';
    const task = await started();
    const worse = { title: 'Retry', severity: 'blocking', lane: 'correctness', body: 'Now it loses data.' };
    await finish(task, { head: A40, findings: [], threads: [{ id: 'T_MINE', action: 'update', finding: worse }] });
    expect(task.review?.counts?.open_blocking).toBe(1);
    expect(gh.calls.filter((c) => c[1].endsWith('/reactions'))).toEqual([]);
  });

  test('a rereview rewrites a changed finding in place', async () => {
    const task = await started();
    const changed = {
      title: 'Retry still duplicates the charge',
      severity: 'blocking',
      lane: 'correctness',
      body: 'Now via the queue.',
    };
    await finish(task, { head: A40, findings: [], threads: [{ id: 'T_MINE', action: 'update', finding: changed }] });
    expect(gh.mutations).toHaveLength(1);
    const [[name, args] = ['', {}]] = gh.mutations;
    expect(name).toBe('updatePullRequestReviewComment');
    expect(args['id']).toBe('C_T_MINE');
    expect(String(args['body'])).toStartWith('**Retry still duplicates the charge** | `🔴 blocking`');
    expect(gh.calls.filter((c) => c[1].endsWith('/reviews'))).toEqual([]);
  });

  test('a review with only a limitation says plainly what was and was not checked', async () => {
    const task = await started();
    qaBox(task);
    const limitation = 'The new screens were not tried on a device: no Android build of this commit exists.';
    await finish(task, { ...QA_DONE, qa: { verdict: 'partial', report: 'qa.md' }, limitation });
    const body = gh.calls.find((c) => c[1].endsWith('/reviews'))?.[2] ?? {};
    const [first, checked, qa] = String(body['body']).split('\n\n');
    expect(first).toBe('**No problems found in what was checked, but part of this PR was not checked.**');
    expect(checked).toBe(`**Not checked:** ${limitation}`);
    expect(qa).toStartWith('**QA:** partly verified · [full report](https://');
  });

  test('a review stopped then carried on publishes its verdict', async () => {
    await started(5923); // a batch of two: it goes on while one is stopped
    const task = await started();
    const e = batchPrs().at(-1);
    ended(task, 'stopped'); // a restart cut its run, and the turn ended as stopped
    await poll();
    expect(e?.state).toBe('stopped');
    machine.beginTurn(task, 't3', 't3'); // T3 carried the chat on
    await poll();
    expect(e?.state).toBe('reviewing');
    await finish(task, CLEAN);
    expect(e?.state).toBe('approved');
    expect(bot.text().toLowerCase()).toContain('approved');
  });

  test('a verdict published on a review the batch had as stopped is recorded', async () => {
    const task = await started();
    const e = batchPrs().at(0);
    if (!e) throw new Error('no entry');
    ended(task, 'answered'); // the live shape: published (counts set), then refused as stopped
    Object.assign(task.review ?? {}, {
      summary: '1 finding · QA partly verified',
      url: `https://github.com/${REPO}/pull/5922#r1`,
    });
    Object.assign(e, {
      state: 'stopped',
      counts: { findings: 1, blocking: 0, open: 0, open_blocking: 0, qa: 'partial' },
    });
    await poll();
    expect(e.state).toBe('approved');
    expect(e.link).toEndWith('#r1');
    expect(e.detail).toStartWith('1 finding');
    expect(bot.text()).toContain(`Review of ${REPO}#5922: approved`);
  });

  test('a slow publish holds neither the pass nor the review open meanwhile', async () => {
    t3QuietSends();
    const task = await started();
    const e = batchPrs().at(0);
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const real = pulls.thumbsUp;
    spyOn(pulls, 'thumbsUp').mockImplementation(async (app, f) => {
      await gate;
      await real(app, f);
    });
    ended(task, 'answered');
    reviews.handOver(task, boxOf(task), CLEAN);
    try {
      await reviews.tick(); // its turn is over, but its verdict is on the way: not a failure, no reminder
      expect(e?.state).toBe('publishing');
      expect(e?.nudged).toBeUndefined();
    } finally {
      open();
    }
    await settled();
    await poll();
    expect(e?.state).toBe('approved');
  });
});

function t3QuietSends(): string[] {
  const sent: string[] = [];
  spyOn(t3, 'send').mockImplementation((_thread, msg) => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  });
  return sent;
}

const QA_MD =
  'Mobile: <img src="home-320.png" width="300" alt="Home">\n\n![Desktop](desk.png)\n\nLog in `/tmp/run.log`';
const QA_DONE: Json = { head: A40, findings: [], qa: { verdict: 'pass', report: 'qa.md' } };
const EVIDENCE = 'example-org/qa-evidence';

function qaBox(task: Task): string {
  const box = boxOf(task);
  writeFileSync(join(box, 'qa.md'), QA_MD);
  for (const name of ['home-320.png', 'desk.png', 'notes.txt']) writeFileSync(join(box, name), '');
  return box;
}

describe('QA', () => {
  test('there is one qa comment per pr edited on every review', async () => {
    setSettings({ qa_evidence_repo: EVIDENCE });
    const task = await started();
    qaBox(task);
    await finish(task, QA_DONE);
    expect(gh.comments).toHaveLength(1);
    const body = String(gh.comments[0]?.['body']);
    expect(body).toStartWith('<!-- companion-qa-report -->');
    const order = gh.calls.map((c) => c[1]);
    const seeded = order.findIndex((p) => p.endsWith('/contents/README.md'));
    expect(seeded).toBeGreaterThan(-1);
    expect(seeded).toBeLessThan(order.findIndex((p) => p.endsWith('/git/blobs'))); // an empty repo takes no blobs
    expect(gh.trees).toHaveLength(1);
    const tree = gh.trees[0]?.['tree'] as Json[];
    const runDir = String(tree[0]?.['path']).split('/').slice(0, -1).join('/');
    expect(runDir).toStartWith(`${REPO}/pr-5922/run-`);
    expect(gh.trees[0]?.['base_tree']).toBe('tree-of-commit0');
    const names = tree.map((t) => asText(t['path']).split('/').at(-1) ?? '');
    expect(names.sort((x, y) => x.localeCompare(y))).toEqual(['desk.png', 'home-320.png']);
    expect(body).toContain(
      `<img src="https://github.com/${EVIDENCE}/raw/commit1/${runDir}/home-320.png" width="300" alt="Home">`,
    );
    expect(body).toContain(`![Desktop](https://github.com/${EVIDENCE}/raw/commit1/${runDir}/desk.png)`);
    expect(body).toContain('`/tmp/run.log`');
    expect(gh.evidence).toBe('commit1');
    expect(gh.calls.filter((c) => c[1].includes('/git/')).every((c) => c[1].includes(EVIDENCE))).toBe(true);
    ended(task);
    const again = await started();
    qaBox(again);
    await finish(again, QA_DONE);
    expect(gh.comments).toHaveLength(1);
    expect(gh.calls.filter((c) => c[0] === 'PATCH').map((c) => c[1])).toContain(`/repos/${REPO}/issues/comments/900`);
    expect(gh.trees[1]?.['base_tree']).toBe('tree-of-commit1');
    expect(gh.evidence).toBe('commit2');
  });

  test('screenshots are stored on the new head when another review moves the evidence branch first', async () => {
    setSettings({ qa_evidence_repo: EVIDENCE });
    gh.evidence = 'commit0';
    gh.racing = 2;
    const task = await started();
    qaBox(task);
    await finish(task, QA_DONE);
    expect(gh.trees.map((x) => x['base_tree'])).toEqual(['tree-of-commit0', 'tree-of-other1', 'tree-of-other0']);
    expect(gh.calls.filter((c) => c[1].endsWith('/git/blobs'))).toHaveLength(2);
    expect(gh.evidence).toBe('commit3');
    expect(String(gh.comments[0]?.['body'])).toContain(`${EVIDENCE}/raw/commit3/`);
    expect(bot.text()).not.toContain('could not store them');
  });

  test('screenshots that cannot be stored are marked and the thread says why', async () => {
    setSettings({ qa_evidence_repo: EVIDENCE });
    spyOn(pulls, 'uploadImages').mockRejectedValue(
      new GitHubError({ status: 403, detail: 'Resource not accessible by integration' }),
    );
    const before = config.COMP.db.select().from(sentTable).all().length;
    const task = await started();
    qaBox(task);
    await finish(task, QA_DONE);
    expect(String(gh.comments[0]?.['body'])).toContain('_(screenshot not attached: home-320.png)_');
    expect(bot.text()).toContain(`could not store them in ${EVIDENCE}`);
    // the review itself went out: not a message that was not sent
    const kept = config.COMP.db.select().from(sentTable).all().slice(before);
    expect(kept.filter((m) => m.to === `${REPO}#5922`).map((m) => m.ok)).toEqual([true]);
  });

  test('without an evidence repository screenshots are marked not stored', async () => {
    const task = await started();
    qaBox(task);
    await finish(task, QA_DONE);
    expect(String(gh.comments[0]?.['body'])).toContain('_(screenshot not attached: desk.png)_');
    expect(gh.trees).toEqual([]);
    expect(bot.text()).toContain('no QA screenshots repository is set');
  });

  test('old evidence is pruned with its history', async () => {
    const at = 1_800_000_000_000;
    const atSeconds = at / SECOND_MS; // the run-<epoch seconds> folders' unit
    gh.evidence = 'commit9';
    gh.listing = [
      { path: 'README.md', mode: '100644', type: 'blob', sha: 'r' },
      { path: `${REPO}/pr-1/run-${atSeconds - 90 * 86400}/old.png`, mode: '100644', type: 'blob', sha: 'o' },
      { path: `${REPO}/pr-2/run-${atSeconds - 86400}/new.png`, mode: '100644', type: 'blob', sha: 'n' },
      { path: `${REPO}/pr-2`, mode: '040000', type: 'tree', sha: 't' },
    ];
    expect(await pulls.pruneEvidence(gh, EVIDENCE, at)).toBe(1);
    expect(gh.trees).toHaveLength(1);
    expect(gh.trees[0]?.['base_tree']).toBeUndefined();
    expect(((gh.trees.at(0)?.['tree'] as Json[] | undefined) ?? []).map((e) => e['sha'])).toEqual(['r', 'n']);
    const refs = gh.calls.filter((c) => c[0] === 'PATCH' && c[1].endsWith('/git/refs/heads/main'));
    expect(refs).toHaveLength(1);
    expect(refs[0]?.[2]?.['force']).toBe(true);
    expect(await pulls.pruneEvidence(gh, EVIDENCE, at - 100 * DAY_MS)).toBe(0);
  });

  test('screenshots named any way become their uploaded copies', () => {
    const urls = { 'a.png': 'https://x/a.png', 'b.png': 'https://x/b.png' };
    const text = report.qaBody('see `/tmp/a.png` and <img alt="B" src="./b.png" width="600">', urls);
    expect(text).toBe('see ![a](https://x/a.png) and <img alt="B" src="https://x/b.png" width="600">');
    expect(report.qaBody('<img src="c.png" width="300">', {}, ['c.png'])).toBe('_(screenshot not attached: c.png)_');
  });
});

describe('the report', () => {
  test('comments sit only on pr side lines of one hunk', () => {
    const files = [{ path: 'a.py', patch: PATCH }];
    expect(report.placeable(files, 'a.py', 12)).toBe(true);
    expect(report.placeable(files, 'a.py', 15, 10)).toBe(true);
    expect(report.placeable(files, 'a.py', 16)).toBe(false);
    expect(report.placeable(files, 'a.py', 12, 9)).toBe(false);
    expect(report.placeable(files, 'b.py', 12)).toBe(false);
  });

  test('the hub gets the few diff lines a comment sits on not the diff', () => {
    expect(report.excerpt(PATCH, 12, null, 1)).toBe('+b\n+c\n+d'); // line 12 is "+c": one line either side
    expect(report.excerpt(PATCH, 15, 14, 0)).toBe(' e\n f'); // a range: its own lines
    expect(report.excerpt('', 12)).toBe('');
    expect(report.excerpt(PATCH, null)).toBe('');
  });

  test('a review starts without the diff and publish reads only the commented files', async () => {
    const f = await pulls.facts(gh, REPO, 5922);
    expect(f.files).toEqual([{ path: 'api/f.py', status: 'modified', additions: 3, deletions: 0 }]);
    expect(f.changed).toBe(1);
    expect(gh.calls.filter((c) => c[1].includes('/files'))).toEqual([]); // nothing of the diff to start
    const target = { repo: REPO, number: 5922, installation: 7, url: '' };
    expect(await pulls.patches(gh, target, new Set(['api/f.py']))).toEqual({ 'api/f.py': PATCH }); // other.py's not kept
  });

  test('long text is cut after a sentence or between words', () => {
    const sentences = reviews.trim('This is one sentence. '.repeat(40), 500);
    expect(sentences.length).toBeLessThanOrEqual(500);
    expect(sentences).toEndWith('sentence. …');
    const words = reviews.trim('word '.repeat(300), 500);
    expect(words.length).toBeLessThanOrEqual(500);
    expect(words).toEndWith('word …');
    expect(reviews.trim('short', 500)).toBe('short');
  });

  test('finished lines say their counts and wait for the running ones', () => {
    const e: ReviewEntry = {
      id: `${REPO}#6129`,
      url: 'https://x/6129',
      title: 'A title that goes on for well over forty characters',
    };
    expect(reviews.line({ ...e, task: 'k', state: 'reviewing' })).toBe(
      '- [#6129](https://x/6129) A title that goes on for well over…',
    );
    const approved: ReviewEntry = {
      ...e,
      state: 'approved',
      counts: { findings: 2, blocking: 0, open: 0, open_blocking: 0, qa: '' },
    };
    expect(reviews.line(approved)).toEndWith('over… · 2 findings');
    const changes: ReviewEntry = {
      ...e,
      state: 'changes',
      counts: { findings: 3, blocking: 1, open: 0, open_blocking: 0, qa: 'fail' },
      detail: 'QA found problems',
    };
    expect(reviews.line(changes)).toEndWith('over… · 1 blocking');
    expect(reviews.line({ ...changes, title: 'feat(api)!: add photo checks' })).toContain('6129) add photo checks · ');
    expect(
      reviews.cardOf({ prs: [approved, { ...e, task: 'k', state: 'waiting', wait: { why: 'limit', since: 0 } }] })[0],
    ).toBe('Reviewing 2 pull requests · 1 done · 1 paused for the usage limit');
  });
});

describe('reminders', () => {
  // The lead chat as T3 shows it: idle, its QA helper running or done, its last words a summary.
  function leadChat(qaRunning: boolean): void {
    const said = 'No findings · QA: 7 of 7 claims pass';
    spyOn(t3, 'snapshot').mockResolvedValue({
      ...aSnapshot('completed'),
      last_done: '2026-12-02T09:00:00.000Z',
      messages: [['M1', '2026-12-02T09:00:00.000Z', said]],
      workers: [['T_QA', 'QA', qaRunning]],
    });
  }

  // One look at the idle chat, its wait for more workers (SETTLE) long over.
  async function idleTick(task: Task): Promise<void> {
    task.quiet_since = 1;
    await tasks.tick(task);
  }

  function reminded(sent: string[]): string[] {
    return sent.filter((m) => m.startsWith('Your turn ended without handing the review over'));
  }

  test('a clean review that ends on its summary after qa is reminded once and approved', async () => {
    const sent = t3QuietSends();
    const task = await started();
    const e = batchPrs().at(0);
    leadChat(true);
    await idleTick(task);
    await poll();
    expect(sent).toEqual([]);
    expect(machine.running(task)).toBe(true);
    expect(e?.state).toBe('reviewing'); // QA still out: the turn isn't over
    leadChat(false);
    await idleTick(task); // QA reported, the lead ended on its summary without review.json
    expect(sent).toEqual([]);
    expect(machine.outcome(task)).toBe('answered'); // no reminder inside the turn
    await poll();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('A clean review is still handed over: "findings": []');
    expect(sent[0]).toContain('not a hand-over');
    expect(machine.running(task)).toBe(true);
    expect(e?.nudged).toBe(true);
    await finish(task, CLEAN); // findings: [], its earlier thread fixed
    await idleTick(task);
    await poll();
    expect(e?.state).toBe('approved');
    expect(sent).toHaveLength(1);
    expect(gh.calls.filter((c) => c[0] === 'POST').map((c) => c[1])).toEqual([`/repos/${REPO}/issues/5922/reactions`]);
  });

  test('a review ending twice without a hand over gets one reminder in all', async () => {
    const sent = t3QuietSends();
    const task = await started();
    const e = batchPrs().at(0);
    leadChat(false);
    for (let i = 0; i < 2; i++) {
      await idleTick(task);
      await poll();
    }
    await poll();
    expect(sent).toHaveLength(1);
    expect(e?.state).toBe('failed');
    expect(machine.running(task)).toBe(false);
    expect(e?.detail).toBe('It ended without posting a review, even after a reminder.');
  });

  // A review that ended on a question, its batch over, answered from its thread: a re-run.
  async function runAgainAfterItsBatch(): Promise<Task> {
    const task = await started();
    ended(task, 'asked');
    await poll();
    expect(state.review_batch).toBeUndefined();
    spyOn(t3, 'record').mockResolvedValue(IDLE_RECORD);
    await reviews.answer(task, 'Yes, go on', null, '90.1');
    await settled();
    expect(machine.running(task)).toBe(true);
    leadChat(false);
    return task;
  }

  test('a rerun after its batch ended gets the same one reminder then fails', async () => {
    const sent = t3QuietSends();
    const task = await runAgainAfterItsBatch();
    for (let i = 0; i < 2; i++) {
      await idleTick(task);
      await poll();
    }
    await poll();
    expect(reminded(sent)).toHaveLength(1);
    expect(state.review_reruns).toEqual([]);
    expect(machine.running(task)).toBe(false);
    const last = messages().at(-1);
    expect(last?.['text']).toBe(`${REPO}#5922: failed`);
    expect(threadOf(last)).toBe(task.thread_ts);
    expect(blockText(last)).toContain('It ended without posting a review, even after a reminder.');
    expect(blockText(last)).not.toContain('No findings');
  });

  test('a reminded rerun that hands over a clean review is approved', async () => {
    const sent = t3QuietSends();
    const task = await runAgainAfterItsBatch();
    await idleTick(task);
    await poll();
    expect(reminded(sent)).toHaveLength(1);
    expect(machine.running(task)).toBe(true);
    await finish(task, CLEAN);
    await idleTick(task);
    await poll();
    expect(reminded(sent)).toHaveLength(1);
    expect(state.review_reruns).toEqual([]);
    expect(messages().at(-1)?.['text']).toBe(`${REPO}#5922: approved`);
  });

  test('a review held over reviews at a time stays open while its chat is idle, and ends as usual once it goes on', async () => {
    t3QuietSends();
    const task = await started();
    const e = batchPrs().at(0);
    spyOn(t3, 'snapshot').mockImplementation(
      () =>
        Promise.resolve({
          running: false,
          last_status: 'completed',
          last_done: '2026-12-02T09:00:00.000Z',
          messages: [],
          requests: [],
          asked: [],
          workers: [],
          prs: [],
          interrupted_at: null,
          typed: null,
          limit: [false, null],
        }) as never,
    );
    machine.pause(task, Date.now(), null, null, 'slot');
    for (let i = 0; i < 3; i++) {
      await idleTick(task);
      await poll();
    }
    expect(machine.running(task)).toBe(true); // an idle held chat is no ended turn
    expect(machine.paused(task)?.why).toBe('slot');
    expect([e?.state, e?.wait?.why]).toEqual(['waiting', 'slot']);
    machine.unpause(task); // told to continue: the chat ran again
    await finish(task, CLEAN);
    await idleTick(task);
    await poll();
    expect(String(messages().at(-1)?.['text'])).toContain('#5922: approved');
  });

  test('a review whose run failed on an expired sign-in waits for it, then goes on and posts as usual', async () => {
    const sent = t3QuietSends();
    spyOn(t3, 'loginChangedAt').mockResolvedValue(1000);
    const task = await started();
    const card = cardTs();
    const e = batchPrs().at(0);
    spyOn(t3, 'snapshot').mockResolvedValue({
      ...aSnapshot('failed'),
      last_done: '2026-12-02T09:00:00.000Z',
      error: '{"failure":{"message":"Failed to authenticate: this login cannot be renewed"}}',
    });
    await idleTick(task);
    await poll();
    expect(machine.running(task)).toBe(true);
    expect([e?.state, e?.wait?.why]).toEqual(['waiting', 'sign_in']);
    expect(cardNow(card)).toContain(':double_vertical_bar:');
    expect(cardNow(card)).toContain('waiting for you to sign in again');
    expect(cardNow(card)).not.toContain(':x:');
    const notice = messages().filter((m) => m['text'] === 'Waiting for you to sign in again');
    expect(notice).toHaveLength(1);
    pullsListed(5922);
    const row = reviews.rows(publish.card).find((r) => r.number === 5922);
    expect(row?.review).toMatchObject({ status: 'paused', signin: true }); // the hub's PR list says it too
    await poll();
    expect(messages().filter((m) => m['text'] === 'Waiting for you to sign in again')).toHaveLength(1);

    spyOn(t3, 'loginChangedAt').mockResolvedValue(Date.now() + 5 * SECOND_MS); // signed in again
    await idleTick(task);
    expect(sent).toEqual([briefs.resume('signin')]);
    leadChat(false); // the chat ran again
    await finish(task, CLEAN);
    await idleTick(task);
    await poll();
    expect(e?.state).toBe('approved');
    expect(e?.wait).toBeUndefined();
    expect(cardNow(card)).toContain(':white_check_mark:');
  });

  // A review whose T3 run failed, its batch over and its card saying so, that the owner then continued in T3.
  async function continuedInT3(rebuilt: boolean): Promise<[Task, string]> {
    const task = await started();
    const card = cardTs();
    task.latest = 'Failed to authenticate.';
    ended(task, 'failed');
    await poll();
    expect(state.review_batch).toBeUndefined();
    expect(cardNow(card)).toContain(':x:');
    if (rebuilt) delete state.review_ended; // its batch ended before ended batches were kept
    machine.beginTurn(task, 't3', 't3'); // tasks.resumeIfRunning: its chat runs again
    await poll();
    return [task, card];
  }

  for (const rebuilt of [false, true]) {
    test(`a failed review continued in T3 is back on its card and posts as usual${rebuilt ? ' (batch rebuilt)' : ''}`, async () => {
      t3QuietSends();
      const [task, card] = await continuedInT3(rebuilt);
      const back = messages().filter((m) => m['text'] === `Back on it: ${REPO}#5922`);
      expect(back).toHaveLength(1);
      expect(threadOf(back[0])).toBe(task.thread_ts);
      expect(cardNow(card)).toContain(':arrows_counterclockwise:');
      expect(cardNow(card)).not.toContain(':x:');
      await poll();
      expect(messages().filter((m) => m['text'] === `Back on it: ${REPO}#5922`)).toHaveLength(1); // said once
      leadChat(false);
      await finish(task, CLEAN);
      await idleTick(task);
      await poll();
      expect(machine.running(task)).toBe(false);
      const last = messages().at(-1);
      expect(last?.['text']).toBe(`${REPO}#5922: approved`);
      expect(threadOf(last)).toBe(task.thread_ts);
      expect(cardNow(card)).toContain(':white_check_mark:');
      expect(cardNow(card)).toContain('Reviewed 1 pull request');
      expect(gh.calls.filter((c) => c[0] === 'POST').map((c) => c[1])).toContain(
        `/repos/${REPO}/issues/5922/reactions`,
      );
      expect(state.review_reruns).toEqual([]);
    });
  }

  test('a review that ends without posting is reminded once and then posts as usual', async () => {
    const sent = t3QuietSends();
    const task = await started();
    const e = batchPrs().at(0);
    task.latest = 'No findings';
    ended(task);
    await poll();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`${briefs.outbox(task.outbox)}/review.json`);
    expect(sent[0]).toContain('never post, comment or approve on GitHub');
    expect(e?.nudged).toBe(true);
    expect(e?.state).toBe('reviewing');
    expect(machine.running(task)).toBe(true);
    expect(machine.turn(task).by).toBe('system');
    await poll();
    expect(sent).toHaveLength(1);
    expect(state.review_batch).toBeTruthy();
    await finish(task, CLEAN);
    expect(e?.state).toBe('approved');
    expect(sent).toHaveLength(1);
    expect(messages().at(-1)?.['text']).toBe(`Review of ${REPO}#5922: approved`);
  });

  test('a reminded review that ends again without posting fails and the batch waits for it', async () => {
    setSettings({ review_slots: '2' });
    const sent = t3QuietSends();
    pullsListed(5922, 5923);
    expect(await askReview(REPO, 5922)).toBe('');
    expect(await askReview(REPO, 5923)).toBe('');
    await poll();
    const a = review(5922);
    const b = review(5923);
    b.latest = 'No findings';
    ended(b);
    await poll();
    await finish(a, { head: A40, findings: FINDINGS });
    expect(sent).toHaveLength(1);
    expect(state.review_batch).toBeTruthy();
    expect(messages().some((m) => String(m['text']).startsWith('All '))).toBe(false);
    ended(b);
    await poll();
    expect(sent).toHaveLength(1);
    expect(state.review_batch).toBeUndefined();
    const done = messages().at(-1);
    expect(done?.['text']).toBe('All 2 reviews done');
    const lines = blockText(done).split('\n').slice(1);
    expect(lines[0]).toContain(' · changes requested');
    expect(lines[1]).toEndWith('· failed · It ended without posting a review, even after a reminder.');
  });

  for (const outcome of ['stopped', 'asked', 'failed'] as const) {
    test(`a ${outcome} review is never reminded`, async () => {
      const sent = t3QuietSends();
      const task = await started();
      const e = batchPrs().at(0);
      ended(task, outcome);
      await poll();
      expect(sent).toEqual([]);
      expect(e?.state).toBe(outcome);
      expect(e?.nudged).toBeUndefined();
    });
  }

  test('a review its owner stopped from the hub settles as stopped and is never reminded', async () => {
    const sent = t3QuietSends();
    const task = await started();
    const e = batchPrs().at(0);
    leadChat(false);
    spyOn(t3, 'stop').mockResolvedValue({ ok: true });
    spyOn(t3, 'settles').mockResolvedValue(true);
    expect(await tasks.stopByOwner(task)).toBe('');
    await poll();
    await poll();
    expect(sent).toEqual([]);
    expect(machine.running(task)).toBe(false);
    expect(e?.state).toBe('stopped');
    expect(e?.detail).toBe('Cancelled: you stopped it');
    expect(e?.nudged).toBeUndefined();
  });

  test('bug 7 and bug 12: a review its owner stopped in T3 settles as stopped, never "working" and never reminded', async () => {
    const sent = t3QuietSends();
    const task = await started();
    const e = batchPrs().at(0);
    const long = new Date(Date.now() - 3_600_000).toISOString();
    spyOn(t3, 'snapshot').mockResolvedValue({
      ...aSnapshot('interrupted'),
      last_done: long,
      interrupted_at: long,
      interrupted_cut: 'owner',
    });
    await idleTick(task);
    await poll();
    expect(sent).toEqual([]);
    expect(machine.outcome(task)).toBe('stopped');
    expect(e?.state).toBe('stopped');
  });

  test('a reminder is remembered across a restart', async () => {
    const sent = t3QuietSends();
    const task = await started();
    ended(task);
    await poll();
    save();
    reload();
    const e = batchPrs().at(0);
    expect(e?.nudged).toBe(true);
    expect(machine.running(review(5922))).toBe(true);
    ended(review(5922));
    await poll();
    expect(sent).toHaveLength(1);
    expect(batchPrs()[0]?.state ?? 'failed').toBe('failed');
    expect(e?.detail ?? '').toContain('even after a reminder');
  });
});

describe('batches', () => {
  test('a hub run of three has one card a quiet reply per review and one done message', async () => {
    setSettings({ review_slots: '2' });
    pullsListed(5922, 5923, 5924);
    for (const n of [5922, 5923, 5924]) expect(await askReview(REPO, n)).toBe('');
    expect(messages()).toHaveLength(1);
    const card = messages().at(0);
    const ts = cardTs();
    expect([card?.['channel'], threadOf(card), ts]).toEqual(['D_OWNER', null, '1.0']);
    expect(cardNow(ts)).toStartWith(':mag: **Reviewing 3 pull requests · 3 queued**\n\n');
    expect(cardNow(ts)).toContain(`[#5924](https://github.com/${REPO}/pull/5924) PR 5924`);
    expect(cardNow(ts)).toContain(':hourglass_flowing_sand: **Queued**\n- [#5922]');

    await poll();
    expect(messages()).toHaveLength(1);
    let lines = cardNow(ts).split('\n');
    expect(lines[2]).toEndWith('**Reviewing**');
    expect(lines.slice(3, 5).map((l) => /#\d+/.exec(l)?.[0])).toEqual(['#5922', '#5923']);
    expect(lines[6]).toEndWith('**Queued**');
    expect(lines[7]).toContain('#5924');
    const first = review(5922);
    const second = review(5923);
    expect([first.thread_ts, second.thread_ts]).toEqual([ts, ts]);
    expect(first.line).toBeNull();
    expect(keyOf(first)).not.toBe(keyOf(second));

    await finish(first, { head: A40, findings: FINDINGS });
    const after = messages().slice(1);
    expect(after).toHaveLength(1);
    const done = after.at(0);
    expect([threadOf(done), done?.['text']]).toEqual([ts, `${REPO}#5922: changes requested`]);
    expect(noteText(blocksOf(done).at(1))).toBe('1 of 3 reviews done');
    expect(cardNow(ts)).toMatch(/\*\*Changes requested\*\*\n- \[#5922\].* · 2 blocking/); // its new one and the open one
    expect(cardNow(ts)).toStartWith(':mag: **Reviewing 3 pull requests · 1 done');
    const runs = reviews.rows(() => ({ status: 'done', outcome: '' }) as CardRow).map((p) => p.review?.run);
    expect(runs).toEqual([
      { n: 1, of: 3, done: true },
      { n: 2, of: 3, done: false },
      { n: 3, of: 3, done: false },
    ]);

    ended(first);
    await poll();
    const third = review(5924);
    await finish(second, CLEAN);
    third.latest = 'The build broke on install.';
    ended(third, 'failed');
    ended(second);
    await poll();

    expect(messages().some((m) => m['reply_broadcast'])).toBe(false);
    const replies = messages()
      .filter((m) => threadOf(m) === ts)
      .map((m) => m['text']);
    expect(replies).toEqual([`${REPO}#5922: changes requested`, `${REPO}#5923: approved`, `${REPO}#5924: failed`]);
    const top = messages().filter((m) => threadOf(m) === null);
    expect(top.map((m) => m['text'])).toEqual(['Reviewing 1 pull request · 1 queued', 'All 3 reviews done']);
    lines = blockText(top[1]).split('\n').slice(1);
    expect(lines.map((l) => l.split(' · ')[1])).toEqual(['changes requested', 'approved', 'failed']);
    expect(lines[2]).toContain('The agent run failed.');
    expect(lines[2]).not.toContain('The build broke on install.'); // the agent's words are never quoted
    expect(cardNow(ts)).toStartWith(':checkered_flag: **Reviewed 3 pull requests · 2 done · 1 failed**\n\n');
    expect(state.review_batch).toBeUndefined();
  });

  test('a run asked in a slack thread stays in that thread', async () => {
    const link = `https://github.com/${REPO}/pull/`;
    expect(await reviews.fromSlack('C1', '60.1', '60.1', `<@BCOMPANION> review ${link}5922`)).toBe(true);
    expect(await reviews.fromSlack('C1', '60.1', '60.2', `<@BCOMPANION> review ${link}5923`)).toBe(true);
    expect(await reviews.fromSlack('C1', '61.1', '61.1', `<@BCOMPANION> review ${link}5924`)).toBe(true);
    const joined = messages().at(-1);
    expect(threadOf(joined)).toBe('61.1');
    expect(String(joined?.['text'])).toMatch(/Added app#5924 to .*the review batch/); // a link to the batch's card
    await poll();
    const [a, b, c] = [review(5922), review(5923), review(5924)];
    expect(new Set([a, b, c].map((t) => `${t.channel} ${t.thread_ts}`))).toEqual(new Set(['C1 60.1']));
    await finish(a, CLEAN);
    await finish(b, { head: A40, findings: FINDINGS });
    ended(c, 'stopped');
    await poll();
    const inThread = messages()
      .filter((m) => threadOf(m) === '60.1')
      .map((m) => String(m['text']));
    expect(inThread.slice(1)).toEqual([
      `${REPO}#5922: approved`,
      `${REPO}#5923: changes requested`,
      `${REPO}#5924: stopped`,
      'All 3 reviews done',
    ]);
    expect(inThread[0]).toStartWith('Reviewing 1 pull request');
    expect(messages().filter((m) => threadOf(m) === '61.1')).toHaveLength(1);
    expect(messages().some((m) => m['reply_broadcast'])).toBe(false);
  });

  test('a run of one says it is done exactly once', async () => {
    const task = await started();
    await finish(task, CLEAN);
    ended(task);
    await poll();
    expect(messages()).toHaveLength(2);
    const [card, done] = [messages().at(0), messages().at(1)];
    expect([threadOf(card), threadOf(done)]).toEqual([null, null]);
    expect(done?.['text']).toBe(`Review of ${REPO}#5922: approved`);
    expect(cardNow('1.0')).toStartWith(':checkered_flag: **Reviewed 1 pull request');
  });

  test('the hub gets a short review once it is done', async () => {
    setSettings({ review_slots: '1' });
    pullsListed(5922, 5923);
    for (const n of [5922, 5923]) await askReview(REPO, n);
    await poll();
    const task = review(5922);
    let shown = new Map(reviews.rows(publish.card).map((r) => [r.number, r.review]));
    expect(shown.get(5922)?.status).toBe('working');
    expect(shown.get(5923)?.status).toBe('queued');
    expect(shown.get(5922)?.detail).toBeUndefined();
    expect(shown.get(5923)?.detail).toBeUndefined();
    qaBox(task);
    await finish(task, { ...QA_DONE, findings: FINDINGS });
    ended(task);
    shown = new Map(reviews.rows(publish.card).map((r) => [r.number, r.review]));
    expect(shown.get(5923)?.detail).toBeUndefined();
    const detail = shown.get(5922)?.detail;
    const [blocking, nit] = [detail?.findings.at(0), detail?.findings.at(1)];
    expect(blocking).toEqual({
      title: 'Retry duplicates the charge',
      severity: 'blocking',
      lane: 'correctness',
      path: 'api/f.py',
      line: 12,
      start_line: 11,
      body: 'When the call times out the retry charges again.',
      link: `https://github.com/${REPO}/blob/${A40}/api/f.py#L11-L12`,
      excerpt: ' a\n+b\n+c\n+d\n e\n f', // the lines it sits on, three either side: not the diff
    });
    expect(nit?.severity).toBe('non-blocking');
    expect(nit?.link).toEndWith('/api/g.py#L3');
    expect(nit?.excerpt).toBe(''); // api/g.py: not in the diff read, so no lines to show
    expect([detail?.qa.verdict, detail?.qa.url]).toEqual(['pass', 'https://github.com/qa/900']);
    expect(detail?.qa.text).toStartWith('Mobile: _(screenshot not attached: home-320.png)_');
    expect(detail?.review_url).toBe('https://github.com/review/1');
  });

  test('reviews stopped by the usage limit pause on a short calm card', async () => {
    setSettings({ review_slots: '3' });
    spyOn(t3, 'snapshot').mockResolvedValue({
      ...aSnapshot('failed'),
      last_done: '2026-11-16T20:00:00.000Z',
      limit: [true, Date.now() + HOUR_MS], // the agent read the 5-hour limit's notice
    });
    pullsListed(5922, 5923, 5924);
    for (const n of [5922, 5923, 5924]) await askReview(REPO, n);
    await poll();
    const ts = cardTs();
    const [a, b, c] = [review(5922), review(5923), review(5924)];
    for (const t of [a, b]) await tasks.tick(t); // hits the limit
    await finish(c, CLEAN);
    ended(c);
    await poll();
    await poll();
    expect(machine.running(a)).toBe(true);
    expect(a.paused).toBeTruthy();
    expect(b.paused).toBeTruthy();
    expect(state.review_batch).toBeTruthy();
    expect(a.phase).toBe('paused');
    const md = cardNow(ts);
    const [head, , ...lines] = md.split('\n');
    const resumes = say(a.paused?.resumes_at, 'near');
    expect(head).toBe(`:mag: **Reviewing 3 pull requests · 1 done · 2 paused until ${resumes}**`);
    expect(lines[0]).toBe(':double_vertical_bar: **Paused**');
    expect(lines[1]).toStartWith('- [#5922](');
    expect(lines[4]).toBe(':white_check_mark: **Approved**');
    expect(md).not.toContain('resets');
    const toldOnce = messages().filter((m) => m['text'] === 'Paused for the usage limit');
    expect(toldOnce).toHaveLength(1);
    expect(threadOf(toldOnce[0])).toBe(ts);
    expect(blockText(toldOnce[0])).toContain(`reviews resume at ${resumes}`);
    expect(messages().some((m) => String(m['text']).startsWith('All '))).toBe(false);
    const shown = new Map(reviews.rows(publish.card).map((p) => [p.number, p.review]));
    expect(shown.get(5922)?.status).toBe('paused');
    expect(shown.get(5922)?.resumes_at).toBe(a.paused?.resumes_at ?? null);
  });

  test('a paused review whose restart the owner cancelled reads cancelled, not a resume time', async () => {
    spyOn(t3, 'snapshot').mockResolvedValue({
      ...aSnapshot('failed'),
      last_done: '2026-11-16T20:00:00.000Z',
      limit: [true, Date.now() + HOUR_MS], // resets in an hour
    });
    pullsListed(5922);
    await askReview(REPO, 5922);
    await poll();
    const a = review(5922);
    await tasks.tick(a); // hits the limit
    await poll();
    await tasks.tick(a); // still waiting: nothing cancelled yet
    expect(a.paused).toBeTruthy();
    const told = state.review_batch?.limit_msg ?? '';
    expect(cardNow(told)).toContain('reviews resume at');
    const closed = spyOn(t3, 'pauseClosed').mockResolvedValue('its restart was cancelled');
    closed.mockClear(); // the harness's spy, already asked once
    await tasks.tick(a); // looked at most once a minute
    expect(closed).not.toHaveBeenCalled();
    if (a.paused) a.paused.checked = 0;
    await tasks.tick(a);
    expect(closed).toHaveBeenCalledWith(a.thread);
    expect([machine.running(a), machine.outcome(a), a.paused]).toEqual([false, 'stopped', undefined]);
    await poll();
    expect(cardNow(told)).toBe(
      ":black_square_for_stop: Cancelled: The review of example-org/app#5922 won't resume after the usage limit (its restart was cancelled).",
    );
    expect(cardNow(cardTs() || told)).not.toContain('paused');
    expect(reviews.rows(publish.card).find((p) => p.number === 5922)?.review?.status).not.toBe('paused');
  });

  test('a limit whose reset is already past never ends the review: it is told to continue, and the next review waits', async () => {
    setSettings({ review_slots: '1' });
    const sent = t3QuietSends();
    pullsListed(5922, 5923);
    for (const n of [5922, 5923]) await askReview(REPO, n);
    await poll();
    expect(told).toHaveLength(1); // 5923 waits for the one slot
    const a = review(5922);
    const snap = spyOn(t3, 'snapshot').mockResolvedValue({
      ...aSnapshot('failed'),
      last_done: '2026-11-16T20:00:00.000Z',
      limit: [true, Date.now() - HOUR_MS], // the notice's reset time is behind us
    });
    await tasks.tick(a); // hits the limit
    await tasks.tick(a); // a stale reset used to end the turn here, as failed
    await poll();
    expect([machine.running(a), a.phase, told.length]).toEqual([true, 'paused', 1]);
    expect([batchPrs().at(0)?.state, batchPrs().at(0)?.wait?.why]).toEqual(['waiting', 'limit']);
    expect(sent).toEqual([]); // the resumer's grace after the reset has not run out

    if (a.paused) Object.assign(a.paused, { at: Date.now() - 20 * MINUTE_MS, resumes_at: Date.now() - 19 * MINUTE_MS });
    await tasks.tick(a); // T3 never resumed it: the companion tells it to go on
    await tasks.tick(a);
    expect(sent).toEqual([briefs.resume('limit')]); // once, not on every pass
    expect([machine.running(a), a.phase]).toEqual([true, 'paused']);
    await poll();
    expect(told).toHaveLength(1); // the slot is still the paused review's

    snap.mockResolvedValue({ ...aSnapshot('completed'), running: true, started: true, last_done: null });
    await tasks.tick(a); // the chat runs again
    expect(a.paused).toBeUndefined();
    await finish(a, CLEAN);
    ended(a);
    await poll();
    expect(batchPrs().map((e) => e.state)).toEqual(['approved', 'reviewing']);
    expect(told).toHaveLength(2); // now the next review starts
  });

  test('a review waiting for a usage limit is given up only a day after its reset, and then ends failed', async () => {
    const sent = t3QuietSends();
    const a = await started();
    spyOn(t3, 'snapshot').mockResolvedValue({
      ...aSnapshot('failed'),
      last_done: '2026-11-16T20:00:00.000Z',
      limit: [true, Date.now() + HOUR_MS],
    });
    await tasks.tick(a);
    if (a.paused) Object.assign(a.paused, { at: Date.now() - 2 * DAY_MS, resumes_at: Date.now() - DAY_MS - HOUR_MS });
    await tasks.tick(a);
    expect([machine.running(a), machine.outcome(a)]).toEqual([false, 'failed']);
    expect(sent).toEqual([]);
  });

  test('no review starts while the agent is on a usage limit', async () => {
    spyOn(t3, 'pausedUntil').mockResolvedValue(Date.now() + HOUR_MS); // the agent's waits and account pool
    pullsListed(5922);
    expect(await askReview(REPO, 5922)).toBe('');
    await poll();
    expect(told).toEqual([]);
    expect([batchPrs().at(0)?.state, batchPrs().at(0)?.wait?.why]).toEqual(['waiting', 'limit']);
  });

  test("no review starts while one of the companion's own chats waits out the limit, whatever the slots", async () => {
    setSettings({ review_slots: '3' });
    spyOn(t3, 'snapshot').mockResolvedValue({
      ...aSnapshot('failed'),
      last_done: '2026-11-16T20:00:00.000Z',
      limit: [true, Date.now() + HOUR_MS],
    });
    pullsListed(5922, 5923);
    await askReview(REPO, 5922);
    await poll();
    await tasks.tick(review(5922)); // hits the limit, before the agent's own wait is known
    await askReview(REPO, 5923);
    await poll();
    expect(told).toHaveLength(1); // two slots are free, and 5923 still does not start
    expect(batchPrs().map((e) => [e.state, e.wait?.why])).toEqual([
      ['waiting', 'limit'],
      ['waiting', 'limit'],
    ]);
  });

  test('a review held by the usage limit says so on the card, the colleague line and the trace, never "starting"', async () => {
    const resets = Date.now() + HOUR_MS;
    spyOn(t3, 'pausedUntil').mockResolvedValue(resets);
    pullsListed(5922);
    expect(await askReview(REPO, 5922)).toBe('');
    await poll();
    const [e] = batchPrs();
    const until = say(resets, 'near');
    expect([e?.state, e?.wait?.why, e?.wait?.until]).toEqual(['waiting', 'limit', resets]);
    const card = cardNow(cardTs());
    expect(card).toContain(`waiting: usage limit until ${until}`);
    expect(card).not.toContain('starting');
    expect(reviews.statusNote(got(e, 'entry'), null)).toContain(`Waiting: usage limit until ${until}`);
    expect(reviews.rows(noCard).find((p) => p.number === 5922)?.review).toMatchObject({
      status: 'queued',
      outcome: `Waiting: usage limit until ${until}`,
    });
    const steps = COMP.db
      .select()
      .from(eventsTable)
      .where(eq(eventsTable.task, e?.job ?? ''))
      .all();
    // the step's title says what it waits for (once); the reason and until are its facts
    const waiting = steps.find((s) => (JSON.parse(s.detail ?? '{}') as { step: string }).step === 'waiting');
    expect(waiting?.title).toBe(`Waiting: usage limit until ${until}`);
    expect(JSON.parse(waiting?.detail ?? '{}')).toMatchObject({ data: { why: 'limit', until: resets } });
    expect(JSON.parse(waiting?.detail ?? '{}')).not.toHaveProperty('outcome');
  });

  test('a review held for the sign-in says so, and starts as soon as the agent is signed in again', async () => {
    const [signedOutAt, now] = [Date.now() - MINUTE_MS, Date.now()];
    const a = await started(5922);
    machine.pause(a, signedOutAt, null, null, 'signin');
    pullsListed(5923);
    expect(await askReview(REPO, 5923)).toBe('');
    await poll();
    const waiting = got(
      batchPrs().find((x) => x.id === `${REPO}#5923`),
      'entry',
    );
    expect([waiting.state, waiting.wait?.why]).toEqual(['waiting', 'sign_in']);
    expect(cardNow(cardTs())).toContain('waiting: sign-in');
    expect(reviews.statusNote(waiting, null)).toContain('Waiting: sign-in');
    const login = spyOn(t3, 'loginChangedAt').mockResolvedValue(now); // a re-login after the wait began: the hold is stale at once
    await poll();
    // the wake reads the sign-in again (not the 30 s cached answer), so a re-login wakes it on this pass
    expect(login).toHaveBeenCalledWith(true);
    expect([waiting.state, waiting.wait]).toEqual(['requested', undefined]); // its job is promoted (reviews-queue.test.ts)
    expect(cardNow(cardTs())).not.toContain('waiting: sign-in');
  });

  test('a limit that ends wakes the reviews it held on the next pass, and one that began before a re-login holds nothing', async () => {
    let until: number | null = Date.now() + HOUR_MS;
    spyOn(t3, 'pausedUntil').mockImplementation(() => Promise.resolve(until));
    pullsListed(5922, 5923);
    for (const n of [5922, 5923]) expect(await askReview(REPO, n)).toBe('');
    await poll();
    expect(batchPrs().map((e) => [e.state, e.wait?.why])).toEqual([
      ['waiting', 'limit'],
      ['waiting', 'limit'],
    ]);
    until = null; // the limit lifted: the pass wakes both, it does not wait for each one's own look
    await reviews.tick();
    expect(batchPrs().map((e) => [e.state, e.wait])).toEqual([
      ['requested', undefined],
      ['requested', undefined],
    ]); // the queue promotes their jobs (reviews-queue.test.ts)
    const steps = COMP.db
      .select()
      .from(eventsTable)
      .where(eq(eventsTable.task, batchPrs()[0]?.job ?? ''))
      .all()
      .map((s) => (JSON.parse(s.detail ?? '{}') as { step: string }).step);
    expect(steps).toEqual(['requested', 'gated', 'waiting', 'waited']);
  });

  test('a limit one of the own chats hit before the agent was signed in again holds nothing', async () => {
    const a = await started(5922);
    machine.pause(a, Date.now() - 5 * MINUTE_MS, Date.now() + HOUR_MS, null, 'limit');
    expect(await reviews.limitedUntil()).not.toBeNull();
    spyOn(t3, 'loginChangedAt').mockResolvedValue(Date.now() - MINUTE_MS); // signed in after the chat hit the limit
    expect(await reviews.limitedUntil()).toBeNull();
  });

  test('a question goes to the batch thread and the answer to its own review', async () => {
    const chats: string[] = [];
    const answered: [string, string][] = [];
    spyOn(t3, 'startThread').mockImplementation((_p, title) => {
      chats.push(title);
      return Promise.resolve([`T${chats.length}`, '']);
    });
    spyOn(t3, 'record').mockResolvedValue({ ...IDLE_RECORD, question: true });
    spyOn(t3, 'answer').mockImplementation((tid, msg) => {
      answered.push([tid, msg]);
      return Promise.resolve({ ok: true });
    });
    for (const n of [5922, 5923]) await askReview(REPO, n);
    await poll();
    const [a, b] = [review(5922), review(5923)];
    const ts = a.thread_ts;
    const asking = (rid: string, question: string): unknown => [
      rid,
      'user_input',
      { questions: [{ question, options: [{ label: 'main' }, { label: 'dev' }] }] },
    ];
    const snap = (running = false, reqs: unknown[] = []): t3.Snapshot => ({
      ...aSnapshot(''),
      last_done: null,
      running,
      requests: reqs as t3.Snapshot['requests'],
      workers: [['w1', 'QA', running]],
    });
    const snaps: Record<string, t3.Snapshot> = {
      T1: snap(false, [asking('r1', 'Which base branch?')]),
      T2: snap(true),
    };
    spyOn(t3, 'snapshot').mockImplementation((tid) => Promise.resolve(got(snaps[tid], `snapshot of ${tid}`)));
    for (const t of [a, b]) await tasks.tick(t);
    await poll();
    const after = messages().slice(1);
    expect(after).toHaveLength(1);
    const question = after.at(0);
    expect(threadOf(question)).toBe(ts);
    expect(question?.['reply_broadcast']).toBeFalsy();
    expect(blockText(question)).toStartWith(`:mag: **[${REPO}#5922](https://github.com/${REPO}/pull/5922)**\n`);
    expect(blockText(question)).toContain('Which base branch?');
    expect(cardNow(ts)).toMatch(/\*\*Waiting for you\*\*\n- \[#5922\][^\n]*\n\n\S+ \*\*Reviewing\*\*\n- \[#5923\]/);

    const reply = async (at: string, text: string): Promise<void> => {
      const dm = { channel: 'D_OWNER', channel_type: 'im', thread_ts: ts, ts: at, user: OWNER, text };
      await receive(route, dm, false);
    };
    await reply('90.1', '2');
    expect(answered).toEqual([['T1', 'dev']]);
    expect(a.question).toBeFalsy();
    expect(machine.running(b)).toBe(true);
    expect(b.question).toBeFalsy();

    snaps['T1'] = snap(false, [asking('r2', 'Run QA on mobile too?')]);
    snaps['T2'] = snap(false, [asking('r3', 'Which flag?')]);
    for (const t of [a, b]) await tasks.tick(t);
    await reply('90.2', '1');
    expect(blockText(messages().at(-1))).toContain('Several reviews are going here (#5922, #5923)');
    // recorded as sent to the person who wrote, never to a made-up "you"
    const which = COMP.db
      .select()
      .from(sentTable)
      .all()
      .findLast((m) => m.title === 'Which review is that for?');
    expect(which?.source).toBe('review');
    expect(which?.to).toBe(chat.name(OWNER));
    expect(answered).toHaveLength(1);
    await reply('90.3', '#5923 1');
    expect(answered.at(-1)).toEqual(['T2', 'main']);
    expect(a.question).toBe(true);
    expect(messages()).toHaveLength(5); // the card, three questions, one "which review?"
  });
});

function colleagueDm(ts: string, text: string, who = 'U_ALEX'): Json {
  return { channel: 'D_ALEXBOT', channel_type: 'im', ts, user: who, text };
}

// The grey status line of a colleague's "On it" message, as last posted or edited.
function statusLine(msg: (typeof bot.messages)[number]): string {
  const ts = `${bot.messages.indexOf(msg) + 1}.0`;
  const edits = bot.updates.filter((u) => u['ts'] === ts && u['channel'] === msg['channel']);
  return noteText(blocksOf(edits.at(-1) ?? msg).at(-1));
}

describe('colleagues', () => {
  beforeEach(() => {
    spyOn(requests, 'ownDm').mockResolvedValue(true);
  });

  test('a colleague dms a pr link and hears the result in their thread', async () => {
    setSettings({ github_people: [{ github: 'sam-example', slack: 'U_ALEX' }] });
    await receive(route, colleagueDm('70.1', `hey can you look at this? https://github.com/${REPO}/pull/5922`), false);
    const ack = messages().find((m) => m['channel'] === 'D_ALEXBOT');
    if (!ack) throw new Error('no ack');
    expect([ack['channel'], threadOf(ack)]).toEqual(['D_ALEXBOT', '70.1']);
    expect(blockText(ack)).toContain('On it: reviewing');
    expect(statusLine(ack)).toBe(':seedling: Leafy is working on it · Queued · next up');
    await poll();
    const task = review(5922);
    expect(task.channel).toBe('D_OWNER'); // the batch, and the review's questions, stay with the owner
    expect(cardNow(cardTs())).toContain('· for Alex');
    expect(statusLine(ack)).toStartWith(':seedling: Leafy is working on it · Reviewing · started ');
    task.workers_said = 3;
    task.question = true;
    await poll();
    expect(statusLine(ack)).toBe(':double_vertical_bar: Waiting for Sam to answer a question from the review');
    task.question = false;
    await poll();
    expect(statusLine(ack)).toEndWith(' · 3 reviewers on it');
    const edits = bot.updates.length;
    await poll();
    expect(bot.updates).toHaveLength(edits); // edited only when it changes
    await finish(task, { head: A40, findings: FINDINGS });
    expect(statusLine(ack)).toStartWith(':octagonal_sign: Done at ');
    const theirs = messages().filter((m) => m['channel'] === 'D_ALEXBOT');
    expect(theirs.map((m) => m['text'])).toEqual(['Reviewing app#5922', 'Review of app#5922: changes requested']);
    expect(blockText(theirs.at(-1))).toContain('2 new findings (1 blocking) · 1 earlier blocking finding still open');
    expect(messages().filter((m) => m['channel'] === 'D_U_ALEX')).toEqual([]); // no second DM as the author
  });

  test('a colleagues failed review says so without the details', async () => {
    await receive(route, colleagueDm('71.1', `https://github.com/${REPO}/pull/5922`), false);
    await poll();
    review(5922).latest = 'Internal: the token in /secrets broke';
    ended(review(5922), 'failed');
    await poll();
    const said = messages()
      .filter((m) => m['channel'] === 'D_ALEXBOT')
      .map((m) => blockText(m));
    expect(said.at(-1)).toContain('failed; Sam has the details');
    expect(said.at(-1)).not.toContain('token');
  });

  test('a colleague can queue all their reviews', async () => {
    for (const n of [5922, 5923, 5924, 5925]) {
      await receive(route, colleagueDm(`72.${n}`, `review https://github.com/${REPO}/pull/${n}`), false);
    }
    expect(held()).toEqual([5922, 5923, 5924, 5925]);
    expect(messages().filter((m) => String(m['text']).includes('Not reviewing'))).toEqual([]);
  });

  for (const settings of [{ review_requests: 'off' }, { review_requests: 'access' }, { mode: 'owner' }]) {
    test(`who can ask for reviews is the owners choice: ${JSON.stringify(settings)}`, async () => {
      setSettings(settings);
      await receive(route, colleagueDm('73.1', `https://github.com/${REPO}/pull/5922`), false);
      expect(batchPrs()).toEqual([]);
      expect(messages().at(-1)?.['text']).toBe(`Hi <@U_ALEX>, I only take tasks from <@${OWNER}>.`);
    });
  }

  test('a colleague without a link hears they can ask for a review', async () => {
    await receive(route, colleagueDm('74.1', 'can you fix the login page?'), false);
    expect(String(messages().at(-1)?.['text'])).toContain('but I can review a pull request: send me its GitHub link');
    expect(batchPrs()).toEqual([]);
  });

  test('someone with access still gives tasks that mention a pr', async () => {
    setSettings({ access: ['U_ALEX'] });
    const calls: unknown[] = [];
    spyOn(tasks, 'start').mockImplementation((...a: unknown[]) => {
      calls.push(a);
      return Promise.resolve();
    });
    await receive(route, colleagueDm('75.1', `fix the failing test in https://github.com/${REPO}/pull/5922`), false);
    expect(calls.length).toBeGreaterThan(0);
    expect(batchPrs()).toEqual([]);
  });

  test('someone with access pasting pr links gets a review of each', async () => {
    setSettings({ access: ['U_ALEX'] });
    const calls: unknown[] = [];
    spyOn(tasks, 'start').mockImplementation((...a: unknown[]) => {
      calls.push(a);
      return Promise.resolve();
    });
    await receive(route, colleagueDm('79.1', slackLinks(5922, 5923, 5922)), false);
    expect(calls).toEqual([]);
    expect(held()).toEqual([5922, 5923]);
    const ours = messages()
      .filter((m) => m['channel'] === 'D_ALEXBOT')
      .map((m) => m['text']);
    expect(ours).toEqual(['Reviewing app#5922', 'Reviewing app#5923']);
  });

  test('a colleague pasting a long list gets every pr queued', async () => {
    await receive(route, colleagueDm('79.2', slackLinks(5922, 5923, 5924, 5925, 5926, 5927, 5928)), false);
    expect(held()).toEqual([5922, 5923, 5924, 5925, 5926, 5927, 5928]);
  });

  test('prs in a list that cannot be reviewed are named in one reply', async () => {
    const other = '\n<https://github.com/other/repo/pull/1|github.com/other/repo/pull/1>';
    await receive(route, colleagueDm('79.4', slackLinks(5922) + other), false);
    expect(held()).toEqual([5922]);
    expect(blockText(messages().at(-1))).toStartWith(":warning: Not reviewing:\n- repo#1: I can't see other/repo");
  });

  test('a list sent through an ai app is still a review', async () => {
    // Ali's message as Slack sent it: the links, Slack's "Sent using" footer, then the same links over http
    setSettings({ access: ['U_ALEX'] });
    const calls: unknown[] = [];
    spyOn(tasks, 'start').mockImplementation((...a: unknown[]) => {
      calls.push(a);
      return Promise.resolve();
    });
    const plain = slackLinks(5922, 5923).replaceAll('<https://', '<http://');
    await receive(route, colleagueDm('79.5', `${slackLinks(5922, 5923)} *Sent using* <@U0CLAUDE1>\n${plain}`), false);
    expect(calls).toEqual([]);
    expect(held()).toEqual([5922, 5923]);
  });

  test('a colleague asking for a review already going follows it', async () => {
    const task = await started();
    await receive(route, colleagueDm('76.1', `https://github.com/${REPO}/pull/5922`), false);
    const ack = messages().at(-1);
    if (!ack) throw new Error('no ack');
    expect(blockText(ack)).toContain('Already on it');
    expect(q.held).toEqual([]);
    expect(statusLine(ack)).toStartWith(':seedling: Leafy is working on it · Reviewing');
    expect(cardNow(cardTs())).toContain('· for Alex');
    await receive(route, colleagueDm('76.2', `https://github.com/${REPO}/pull/5922`, 'U_ALI'), false);
    await receive(route, colleagueDm('76.3', `https://github.com/${REPO}/pull/5922`), false);
    expect(blockText(messages().at(-1))).toContain('Still on it');
    await finish(task, CLEAN);
    const results = messages()
      .filter((m) => m['text'] === 'Review of app#5922: approved')
      .map((m) => m['channel']);
    expect(results.sort((x, y) => asText(x).localeCompare(asText(y)))).toEqual(['D_ALEXBOT', 'D_ALEXBOT']); // each follower once (the fake DM is shared)
    expect(told).toHaveLength(1);
  });

  test('a queued colleague sees how many are ahead', async () => {
    setSettings({ review_slots: '1' });
    for (const n of [5922, 5923]) await askReview(REPO, n);
    await poll();
    await receive(route, colleagueDm('77.1', `https://github.com/${REPO}/pull/5924`), false);
    const ack = messages().at(-1);
    if (!ack) throw new Error('no ack');
    expect(statusLine(ack)).toBe(':seedling: Leafy is working on it · Queued · 1 ahead');
    await finish(review(5922), CLEAN);
    ended(review(5922)); // its chat ended: the slot is free
    await poll();
    expect(machine.running(review(5923))).toBe(true);
    expect(statusLine(ack)).toBe(':seedling: Leafy is working on it · Queued · next up');
  });

  test('a dm missed while it could not see it is replayed once', async () => {
    const link = `https://github.com/${REPO}/pull/`;
    const history = [
      { ts: '80.3', user: 'U_ALEX', text: `${link}5923` },
      { ts: '80.2', user: 'U_ALEX', text: `${link}5922` },
      { ts: '80.1', user: 'BCOMPANION', bot_id: 'B1', text: 'Companion reviewed your pull request' },
      { ts: '79.0', user: 'U_ALEX', text: `${link}5924` },
    ];
    spyOn(bot.conversations, 'history').mockResolvedValue({ ok: true, messages: history });
    await routing.replay('D_ALEXBOT');
    await routing.replay('D_ALEXBOT'); // each message is handled once
    await settled();
    expect(held()).toEqual([5922, 5923]);
  });

  test('the hub says who asked for a review', async () => {
    await receive(route, colleagueDm('78.1', `https://github.com/${REPO}/pull/5922`), false);
    await poll();
    const task = review(5922);
    expect(publish.card(keyOf(task), task).requester).toBe('Alex');
    await receive(route, colleagueDm('78.2', `https://github.com/${REPO}/pull/5922`, 'U_ALI'), false);
    expect(publish.card(keyOf(task), task).requester).toBe(`Alex, ${chat.name('U_ALI')}`);
    const other = await started(5923);
    expect(publish.card(keyOf(other), other).requester).toBe(''); // the owner's own: "started by you"
  });

  for (const [linked, mode, dms] of [
    ['sam-example', 'tag', 1],
    ['someone-else', 'tag', 0],
    ['Sam-Example', 'owner', 0],
  ] as const) {
    test(`a linked author hears the result once: ${linked} ${mode}`, async () => {
      setSettings({ mode, github_people: [{ github: linked, slack: 'U_ALI' }, { github: 'x' }] });
      const before = config.COMP.db.select().from(sentTable).all().length;
      const task = await started();
      await finish(task, { head: A40, findings: FINDINGS });
      await finish(task, { head: A40, findings: FINDINGS }); // published again for the same commit
      const sent = messages().filter((m) => m['channel'] === 'D_U_ALI');
      expect(sent).toHaveLength(dms);
      // each result that went to the author is in Sent once
      const logged = config.COMP.db
        .select()
        .from(sentTable)
        .all()
        .slice(before)
        .filter((m) => m.title.startsWith('Review result for') && m.channel === 'D_U_ALI');
      expect(logged.map((m) => [m.title, m.ok])).toEqual(
        Array.from({ length: dms }, () => ['Review result for app#5922', true]),
      );
      if (dms) {
        expect(blockText(sent[0])).toBe(
          `:mag: Leafy reviewed your pull request [app#5922](https://github.com/${REPO}/pull/5922): ` +
            'changes requested · 2 new findings (1 blocking) · 1 earlier blocking finding still open' +
            ' — [see the review](https://github.com/review/1)',
        );
      }
    });
  }
});

const STACK_LINK = `<https://github.com/${REPO}/stack/77|github.com/${REPO}/stack/77>`;

// The PR numbers whose review chat is running.
function underReview(): number[] {
  return Object.values(state.tasks)
    .filter((t) => reviewOf(t).id && machine.running(t))
    .map((t) => reviewOf(t).number ?? 0)
    .sort((a, b) => a - b);
}

function reviewsFor(number: number): Task[] {
  return Object.values(state.tasks).filter((t) => reviewOf(t).number === number);
}

// The review's chat ends; one pass settles it, the next moves its stack on.
async function endReview(number: number, outcome: 'failed' | 'stopped' = 'failed'): Promise<void> {
  ended(review(number), outcome);
  await poll();
  await poll();
}

function said(text: string): boolean {
  return bot.messages.some((m) => JSON.stringify(m).includes(text));
}

describe('asked again on a newer head', () => {
  const C40 = 'c'.repeat(40);
  const SAID = 'newer commits were pushed, reviewing those instead';

  beforeEach(() => {
    spyOn(requests, 'ownDm').mockResolvedValue(true);
  });

  const push = (sha = C40): void => {
    gh.onPull = (pr) => {
      pr['head'] = { sha, ref: 'feat/x', repo: { full_name: REPO } };
    };
  };

  // T3 stops the chat; `queued` collects what was queued and listed at that moment.
  function stoppable(queued: unknown[] = []): void {
    spyOn(t3, 'snapshot').mockResolvedValue(aSnapshot('running'));
    spyOn(t3, 'stop').mockImplementation(() => {
      queued.push([q.held.length, batchPrs().length]);
      return Promise.resolve({ ok: true });
    });
    spyOn(t3, 'settles').mockResolvedValue(true);
  }

  const askedBy = (ts: string): Promise<void> =>
    receive(route, colleagueDm(ts, `https://github.com/${REPO}/pull/5922`), false);
  const theirs = (): Json[] => messages().filter((m) => m['channel'] === 'D_ALEXBOT');

  // Every line ever sent or edited for anyone, to read what was claimed.
  const everything = (): string => JSON.stringify([bot.messages, bot.updates]);

  async function replaced(): Promise<void> {
    await settled();
    await poll();
    await poll();
  }

  test('the running review is stopped, after the new one is queued, and the new one starts', async () => {
    const sent = t3QuietSends();
    const old = await started();
    const queued: unknown[] = [];
    stoppable(queued);
    push();
    expect(await askReview(REPO, 5922)).toBe('');
    await replaced();
    expect(queued).toEqual([[1, 2]]);
    expect(machine.running(old)).toBe(false);
    const [first, second] = batchPrs();
    expect([first?.state, first?.detail]).toEqual(['stopped', SAID]);
    expect(first?.replaced_by).toBe(second?.job);
    expect(second?.state).toBe('reviewing');
    expect(review(5922)).not.toBe(old);
    expect(sent).toEqual([]);
    expect(cardNow(cardTs())).toContain('**Replaced: newer commits were pushed**\n- [#');
    expect(cardNow(cardTs())).toContain('Reviewing 1 pull request');
    const trace = COMP.db
      .select()
      .from(eventsTable)
      .where(eq(eventsTable.task, keyOf(old)))
      .all()
      .map((e) => [e.title, e.to]);
    expect(trace).toContainEqual(['Replaced by a newer review', 'A newer push']);
    expect(everything()).not.toContain('you stopped');
    await finish(review(5922), { ...CLEAN, head: C40 });
    expect(second?.state).toBe('approved');
    expect(messages().filter((m) => String(m['text']).includes('stopped'))).toEqual([]);
  });

  test('those following the old review follow the new one, and are told its end once', async () => {
    setSettings({ github_people: [{ github: 'sam-example', slack: 'U_ALEX' }] });
    await askedBy('90.1');
    await poll();
    const old = review(5922);
    stoppable();
    push();
    expect(await askReview(REPO, 5922)).toBe('');
    await replaced();
    const [first, second] = batchPrs();
    expect(machine.running(old)).toBe(false);
    expect(first?.for).toBeUndefined();
    expect(second?.for?.map((a) => a.user)).toEqual(['U_ALEX']);
    expect(theirs()).toHaveLength(1);
    expect(JSON.stringify(bot.updates)).toContain('Newer commits were pushed, reviewing those instead.');
    await finish(review(5922), { ...CLEAN, head: C40 });
    expect(theirs().map((m) => m['text'])).toEqual(['Reviewing app#5922', 'Review of app#5922: approved']);
  });

  test('a follower who asks again is on the new review once', async () => {
    setSettings({ github_people: [{ github: 'sam-example', slack: 'U_ALEX' }] });
    await askedBy('91.1');
    await poll();
    stoppable();
    push();
    await askedBy('91.2');
    await replaced();
    const [first, second] = batchPrs();
    expect(first?.for).toBeUndefined();
    expect(second?.for?.map((a) => a.user)).toEqual(['U_ALEX']);
    await finish(review(5922), { ...CLEAN, head: C40 });
    const ends = theirs().filter((m) => String(m['text']).startsWith('Review of'));
    expect(ends.map((m) => m['text'])).toEqual(['Review of app#5922: approved']);
  });

  test("a Docket hand-over hears the new review's verdict, not the old one's stop", async () => {
    const back = spyOn(t3, 'handBack').mockResolvedValue();
    const item = { id: 'card-1', kind: 'review', repo: REPO, number: 5922 } as const;
    const took = new Date().toISOString();
    expect(await handing.take(item)).toHaveProperty('asked');
    await poll();
    stoppable();
    push();
    await askReview(REPO, 5922);
    expect(await handing.follow(item, took)).toBe(false);
    await replaced();
    expect(await handing.follow(item, took)).toBe(false);
    await finish(review(5922), { ...CLEAN, head: C40 });
    ended(review(5922), 'answered');
    await poll();
    expect(await handing.follow(item, took)).toBe(true);
    expect(back.mock.calls.map(([b]) => b.state)).toEqual(['done']);
  });

  test('a refused stop leaves both, the new one waiting behind the old', async () => {
    const old = await started();
    spyOn(t3, 'snapshot').mockResolvedValue(aSnapshot('running'));
    spyOn(t3, 'stop').mockResolvedValue({ ok: false, error: 'away' });
    push();
    expect(await askReview(REPO, 5922)).toBe('');
    await replaced();
    expect(machine.running(old)).toBe(true);
    const [first, second] = batchPrs();
    expect([first?.state, first?.replaced_by]).toEqual(['reviewing', undefined]);
    expect(second?.task).toBeUndefined();
    expect(q.held).toHaveLength(1);
  });

  test('a review paused for the usage limit is replaced too', async () => {
    const old = await started();
    stoppable();
    spyOn(machine, 'paused').mockImplementation((t) =>
      t === old && machine.running(t) ? { why: 'limit', at: 0, resumes_at: 0, run: null } : null,
    );
    push();
    expect(await askReview(REPO, 5922)).toBe('');
    await replaced();
    expect(machine.running(old)).toBe(false);
    expect(batchPrs().map((e) => e.detail)).toEqual([SAID, undefined]);
  });

  test('one message asking again for a PR never reuses a job id', async () => {
    const origin: Origin = { channel: 'D_OWNER', thread_ts: '92.1', trigger_ts: '92.1', via: 'dm' };
    await askReview(REPO, 5922, origin);
    await poll();
    stoppable();
    push();
    await askReview(REPO, 5922, origin);
    await replaced();
    const [first, second] = batchPrs();
    expect(second?.job).not.toBe(first?.job);
    expect(second?.state).toBe('reviewing');
  });

  test('a review already handed over is left to post, and the new one queues behind it', async () => {
    await started();
    const e = batchPrs()[0];
    if (e) e.state = 'handed';
    const stop = spyOn(t3, 'stop');
    push();
    const asked = await reviews.request({ pr: { repo: REPO, number: 5922 }, via: 'hub' });
    await settled();
    expect(asked.decision).toEqual({ kind: 'queue', mode: 'behind' });
    expect(stop).not.toHaveBeenCalled();
  });

  test('the new review builds on the last posted one, not on the replaced one', async () => {
    const posted = await started();
    await finish(posted, CLEAN);
    ended(posted, 'answered');
    await poll();
    push();
    await askReview(REPO, 5922);
    await poll();
    const old = review(5922);
    push('d'.repeat(40));
    stoppable();
    await askReview(REPO, 5922);
    await replaced();
    expect(review(5922)).not.toBe(old);
    expect(reviewOf(review(5922)).rereview).toBe(A40);
    expect(reviewOf(review(5922)).rereview_of).toBe(keyOf(posted));
  });
});

describe('the Reviews switch', () => {
  const OFF = 'Reviews are turned off right now.';
  const askedBy = (by: string, extra: Partial<Origin> = {}): Origin => {
    chat.heard('D_ALEXBOT', '83.1', '83.1', by); // the message they asked in, as the listener hears it
    return { channel: 'D_ALEXBOT', thread_ts: '83.1', trigger_ts: '83.1', via: 'chat', by, ...extra };
  };

  test('off: the owner still starts a review by a link in chat', async () => {
    setSettings({ reviews: false });
    await receive(
      route,
      { channel: 'C1', ts: '80.1', user: OWNER, text: `<@BCOMPANION> review https://github.com/${REPO}/pull/5922` },
      true,
    );
    await poll();
    expect(messages().map((m) => m['text'])).not.toContain(OFF);
    expect(underReview()).toEqual([5922]);
  });

  test('off: the owner still starts a review from the hub; a colleague asking is turned down', async () => {
    setSettings({ reviews: false });
    expect(await askReview(REPO, 5922)).toBe('');
    await poll();
    expect(underReview()).toEqual([5922]);
    expect(await askReview(REPO, 5923, askedBy('U_ALEX'))).toBe(OFF);
    expect(held()).toEqual([]);
    expect(batchPrs().map((e) => e.id)).toEqual([`${REPO}#5922`]);
  });

  test("off: a colleague's link gets the reply in its thread and no review starts", async () => {
    setSettings({ reviews: false });
    await receive(route, colleagueDm('84.1', `review https://github.com/${REPO}/pull/5922`), false);
    await poll();
    const theirs = messages().filter((m) => m['channel'] === 'D_ALEXBOT');
    expect([theirs.at(-1)?.['text'], threadOf(theirs.at(-1))]).toEqual([OFF, '84.1']);
    expect(theirs).toHaveLength(1);
    expect(batchPrs()).toEqual([]);
    expect(Object.values(state.tasks)).toEqual([]);
    expect(held()).toEqual([]);
  });

  test("off: a colleague's review the owner approved still runs", async () => {
    setSettings({ reviews: false });
    expect(await askReview(REPO, 5922, askedBy('U_ALEX', { approved_by: OWNER }))).toBe('');
    await poll();
    expect(underReview()).toEqual([5922]);
  });

  test("off: the agent's review item follows who its task is for", async () => {
    setSettings({ reviews: false });
    const t = newTask('C1', '85.1', 'T_ASK', 'review', 'review-box', '85.1', null, ROUTE);
    t.audit = tasks.audit(OWNER, 'in #general');
    expect(await reviews.fromTask(t, [`https://github.com/${REPO}/pull/5922`])).toEqual([['app#5922'], []]);
    expect(held()).toEqual([5922]);
  });

  test("off: the owner's queued review stays queued and starts when its turn comes", async () => {
    setSettings({ review_slots: '1' });
    await started(5922);
    expect(await askReview(REPO, 5923)).toBe('');
    expect(held()).toEqual([5923]);
    setSettings({ review_slots: '1', reviews: false });
    await poll();
    expect(batchPrs().find((e) => e.id === `${REPO}#5923`)?.state).toBe('waiting');
    expect(held()).toEqual([5923]);
    await endReview(5922);
    expect(underReview()).toEqual([5923]);
  });

  test('off: a colleague queued but not started is stopped and told once; the running one finishes', async () => {
    setSettings({ review_slots: '1' });
    const running = await started(5922);
    const first = batchPrs().find((e) => e.id === `${REPO}#5922`);
    await receive(route, colleagueDm('81.1', `https://github.com/${REPO}/pull/5923`), false);
    expect(held()).toEqual([5923]);
    setSettings({ reviews: false });
    await poll();
    q.held.length = 0; // the queue's job is removed with the entry
    await poll();
    const waiting = batchPrs().find((e) => e.id === `${REPO}#5923`);
    expect([waiting?.state, waiting?.detail]).toEqual(['stopped', OFF]);
    const theirs = messages().filter((m) => m['channel'] === 'D_ALEXBOT');
    expect(theirs).toHaveLength(2);
    expect(blockText(theirs[0])).toContain('On it');
    expect(blockText(theirs[1])).toBe(OFF);
    expect(machine.running(running)).toBe(true);
    await finish(running, CLEAN);
    expect(first?.state).toBe('approved');
    expect(messages().filter((m) => m['channel'] === 'D_ALEXBOT')).toHaveLength(2);
  });

  test("off: a colleague's review being sized when it goes off does not start its chat", async () => {
    spyOn(t3, 'models').mockResolvedValue(claudeView());
    spyOn(t3, 'triage').mockImplementation(() => {
      setSettings({ reviews: false });
      return Promise.resolve({ ok: true, text: 'standard', error: '' });
    });
    await receive(route, colleagueDm('86.1', `review https://github.com/${REPO}/pull/5922`), false);
    const e = batchPrs().at(0); // the batch ends with it
    await poll();
    expect(told).toEqual([]);
    expect([e?.state, e?.detail]).toEqual(['stopped', OFF]);
  });

  test("off: the owner's review being sized when it goes off still starts its chat", async () => {
    spyOn(t3, 'models').mockResolvedValue(claudeView());
    spyOn(t3, 'triage').mockImplementation(() => {
      setSettings({ reviews: false });
      return Promise.resolve({ ok: true, text: 'standard', error: '' });
    });
    expect(await askReview(REPO, 5922)).toBe('');
    await poll();
    expect(told).toHaveLength(1);
    expect(underReview()).toEqual([5922]);
  });

  test("the owner's stack goes on to its next review while off", async () => {
    setSettings({ review_slots: '3', reviews: false });
    gh.stacks.set(77, [
      [5922, 'open'],
      [5923, 'open'],
    ]);
    expect(await reviews.fromSlack('C1', '95.1', '95.1', `<@BCOMPANION> ${STACK_LINK}`)).toBe(true);
    await poll();
    expect(underReview()).toEqual([5922]);
    await endReview(5922);
    expect(underReview()).toEqual([5923]);
    expect(said('The pull requests not reviewed yet were left.')).toBe(false);
  });

  test("a colleague's stack whose review ends while off starts no next one", async () => {
    setSettings({ review_slots: '3' });
    const a = await started(5922);
    state.review_stacks = [
      {
        id: `${REPO}/stack/5923`,
        repo: REPO,
        number: 5923,
        state: 'reviewing',
        origin: { channel: 'C1', thread_ts: '82.1', trigger_ts: '82.1', via: 'chat', by: 'U_ALEX' },
        current: `${REPO}#5922`,
        seen: [5922],
        size: 2,
        started: '2026-01-01T00:00:00Z',
      },
    ];
    setSettings({ reviews: false });
    await finish(a, CLEAN);
    expect(state.review_stacks).toEqual([]);
    expect(held()).toEqual([]);
    expect(said('The pull requests not reviewed yet were left.')).toBe(true);
  });

  test('on again: the very next request starts, with no restart, even one turned down a moment ago', async () => {
    setSettings({ reviews: false });
    expect(await askReview(REPO, 5922, askedBy('U_ALEX'))).toBe(OFF);
    setSettings({ reviews: true });
    expect(await askReview(REPO, 5922, askedBy('U_ALEX'))).toBe('');
    await poll();
    expect(underReview()).toEqual([5922]);
  });
});

describe('stacks', () => {
  test('a stack link reviews its open prs one at a time from the bottom', async () => {
    setSettings({ review_slots: '3' });
    gh.stacks.set(77, [
      [5924, 'open'],
      [5922, 'open'],
      [5923, 'closed'],
      [5925, 'open'],
    ]);
    expect(await reviews.fromSlack('C1', '90.1', '90.1', `<@BCOMPANION> ${STACK_LINK}`)).toBe(true);
    expect(said(':books: app stack #77: 3 open pull requests, reviewed one at a time from the bottom.')).toBe(true);
    await poll();
    expect(underReview()).toEqual([5924]);
    await endReview(5924);
    expect(underReview()).toEqual([5922]);
    expect(cardNow(cardTs())).toContain(':books: app stack #77 · 2 of 4 taken · now app#5922 · one at a time');
    await endReview(5922);
    expect(underReview()).toEqual([5925]); // 5923 is closed
    await endReview(5925);
    expect(state.review_stacks ?? []).toEqual([]);
    expect(state.review_batch).toBeUndefined();
    expect(said(':checkered_flag: app stack #77: every open pull request reviewed.')).toBe(true);
  });

  test('prs sent beside their stack are reviewed once in its turn', async () => {
    setSettings({ review_slots: '3' });
    gh.stacks.set(77, [
      [5922, 'open'],
      [5923, 'open'],
    ]);
    expect(await reviews.fromSlack('C1', '91.1', '91.1', `${slackLinks(5922, 5923, 5924)}\n${STACK_LINK}`)).toBe(true);
    await poll();
    expect(underReview()).toEqual([5922, 5924]); // 5924 isn't in the stack: it runs beside it
    await endReview(5922);
    expect(underReview()).toEqual([5923, 5924]);
    await endReview(5923);
    await endReview(5924);
    expect([5922, 5923, 5924].map((n) => reviewsFor(n).length)).toEqual([1, 1, 1]);
  });

  test('a stack waits for its pr already under review instead of running it again', async () => {
    setSettings({ review_slots: '3' });
    gh.stacks.set(77, [
      [5922, 'open'],
      [5923, 'open'],
    ]);
    expect(await askReview(REPO, 5923)).toBe('');
    expect(await reviews.fromSlack('C1', '92.1', '92.1', STACK_LINK)).toBe(true);
    expect(await reviews.fromSlack('C1', '92.2', '92.2', STACK_LINK)).toBe(true);
    expect(said('that stack is already being reviewed, one PR at a time')).toBe(true);
    await poll();
    expect(underReview()).toEqual([5922, 5923]);
    await endReview(5922);
    expect(underReview()).toEqual([5923]);
    expect(reviewsFor(5923)).toHaveLength(1);
    await endReview(5923);
    expect(state.review_stacks ?? []).toEqual([]);
    expect(reviewsFor(5923)).toHaveLength(1);
  });

  test('stopping a stacks review leaves the prs above it', async () => {
    gh.stacks.set(77, [
      [5922, 'open'],
      [5923, 'open'],
    ]);
    expect(await reviews.fromSlack('C1', '93.1', '93.1', STACK_LINK)).toBe(true);
    await poll();
    await endReview(5922, 'stopped');
    expect(underReview()).toEqual([]);
    expect(reviewsFor(5923)).toEqual([]);
    expect(state.review_stacks ?? []).toEqual([]);
    expect(said('stopped at app#5922; the PRs above it were left.')).toBe(true);
  });

  test('a stack link reads as a review and the agent can hand one over', async () => {
    const r = reviews.read(`${STACK_LINK} *Sent using* <@U0CLAUDE1>`);
    expect([r.kind, r.stacks, r.prs]).toEqual(['review', [[REPO, 77]], []]);
    expect(reviews.read(`fix the stack ${STACK_LINK}`).kind).toBe('task');
    gh.stacks.set(77, [[5922, 'open']]);
    const t = newTask('C1', '94.1', 'T_ASK', 'stack', 'stack-box', '94.1', null, ROUTE);
    t.audit = tasks.audit(OWNER, 'in #general');
    expect(await reviews.fromTask(t, [`https://github.com/${REPO}/stack/77`])).toEqual([['app stack #77'], []]);
    expect(held()).toEqual([5922]);
    const [, problems] = await reviews.fromTask(t, [`https://github.com/${REPO}/stack/78`]);
    expect(problems[0]).toStartWith("app stack #78: I couldn't read it from GitHub");
  });
});

describe("the Python companion's queue", () => {
  test('its review_queue becomes review jobs, once, beside the batch it had', async () => {
    // the rows as the Python companion left them: the batch's entries and the queue, a colleague's origin on one
    const origin = { channel: 'D_ALEXBOT', thread_ts: '70.1', trigger_ts: '70.1', via: 'in a DM', by: 'U_ALEX' };
    state.review_batch = {
      channel: 'D_OWNER',
      thread: null,
      card: '1.0',
      prs: [
        { id: `${REPO}#5922`, url: `https://github.com/${REPO}/pull/5922`, title: 'PR 5922', state: 'requested' },
        { id: `${REPO}#5923`, url: `https://github.com/${REPO}/pull/5923`, title: '', state: 'requested' },
      ],
    };
    const rows = [
      { id: `${REPO}#5922`, repo: REPO, number: 5922, origin: null },
      { id: `${REPO}#5924`, repo: REPO, number: 5924, origin },
    ];
    expect(await reviews.migrateQueued(rows)).toBe(3); // 5922 and 5924 from the queue, 5923 the queue had lost
    const ids = q.held.map((h) => h.opts.jobId);
    expect(ids.slice(0, 2)).toEqual([
      `review-${REPO.replace('/', '-')}-5922-python`,
      `review-${REPO.replace('/', '-')}-5924-70.1`,
    ]);
    expect(ids[2]).toStartWith(`review-${REPO.replace('/', '-')}-5923-lost-`);
    expect(batchPrs().map((e) => e.id)).toEqual([`${REPO}#5922`, `${REPO}#5923`, `${REPO}#5924`]);
    expect(batchPrs().every((e) => e.job)).toBe(true);
    expect(await reviews.migrateQueued(rows)).toBe(2); // again: the same jobs, nothing new
    expect(q.held).toHaveLength(3);
    expect(batchPrs()).toHaveLength(3);
    await poll();
    expect(underReview()).toEqual([5922, 5923, 5924]);
    expect(batchPrs().at(2)?.for?.at(0)?.user).toBe('U_ALEX');
  });
});

describe("a finished review leaves the owner's list in T3", () => {
  test('approved, failed and stopped reviews are settled, one still working is not', async () => {
    setSettings({ review_slots: '4' });
    pullsListed(5922, 5923, 5924, 5925);
    for (const n of [5922, 5923, 5924, 5925]) expect(await askReview(REPO, n)).toBe('');
    await poll();
    const [done, failed, stopped, working] = [review(5922), review(5923), review(5924), review(5925)];
    await finish(done, CLEAN);
    expect(chatsSettled).toEqual([done.thread]);
    ended(failed, 'failed');
    ended(stopped, 'stopped');
    await poll();
    expect(chatsSettled.toSorted()).toEqual([done.thread, failed.thread, stopped.thread].toSorted());
    expect(chatsSettled).not.toContain(working.thread);
  });

  test('a review that asked the owner a question is not settled', async () => {
    const task = await started();
    ended(task, 'asked');
    await poll();
    expect(machine.outcome(task)).toBe('asked');
    expect(chatsSettled).toEqual([]);
  });
});

describe('a review held over reviews at a time', () => {
  async function overTheCap(): Promise<{ stopped: string[]; sent: [string, string][] }> {
    setSettings({ review_slots: '2' });
    pullsListed(5922, 5923);
    for (const n of [5922, 5923]) expect(await askReview(REPO, n)).toBe('');
    await poll();
    const stopped: string[] = [];
    const sent: [string, string][] = [];
    spyOn(t3, 'stop').mockImplementation((thread) => {
      stopped.push(thread);
      return Promise.resolve({ ok: true });
    });
    spyOn(t3, 'send').mockImplementation((thread, message) => {
      sent.push([thread, message]);
      return Promise.resolve({ ok: true });
    });
    setSettings({ review_slots: '1' }); // two chats work, one may
    return { stopped, sent };
  }

  test('a chat whose run T3 has not started is not stopped: its continue would wait behind a queue T3 holds', async () => {
    const { stopped } = await overTheCap();
    const run = { ...aSnapshot(null), running: true, started: false };
    spyOn(t3, 'snapshot').mockResolvedValue(run);
    await reviews.tick();
    expect(stopped).toEqual([]);
    expect(machine.paused(review(5923))).toBeNull();
    spyOn(t3, 'snapshot').mockResolvedValue({ ...run, started: true });
    await reviews.tick();
    expect(stopped).toEqual([review(5923).thread]);
    expect(machine.paused(review(5923))?.why).toBe('slot');
  });

  test('it goes on when a slot frees, across a restart, and is told once', async () => {
    const { sent } = await overTheCap();
    spyOn(t3, 'snapshot').mockResolvedValue({ ...aSnapshot(null), running: true, started: true });
    await reviews.tick();
    const thread = review(5923).thread;
    expect(machine.paused(review(5923))?.why).toBe('slot');
    await reviews.tick();
    expect(sent).toEqual([]); // no slot is free yet
    save();
    reload(); // a restart of the companion
    expect(machine.paused(review(5923))?.why).toBe('slot');
    await reviews.tick();
    expect(sent).toEqual([]);
    ended(review(5922), 'failed');
    await poll();
    expect(sent).toEqual([[thread, SLOT_NUDGE]]);
    await reviews.tick();
    expect(sent).toHaveLength(1);
  });
});
