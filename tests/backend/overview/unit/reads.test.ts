// What the hub derives and how it reads companions (hub/tests/test_hub.py HubReads, but the golden screens, which are
// golden.test.ts): pulls' outcomes, the case filters, long threads, one read per companion, and the routes' display keys.
import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { importGraph } from '#packages/platform/src/imports.ts';
import { REPO } from '#tests/support/repo.ts';
import * as actions from '#backend/src/features/companions/utils/actions.ts';
import { emptyCompanionDb } from '#tests/backend/support/hub/companion-db.ts';
import { LINES_SHOWN, TASKS_SHOWN } from '#backend/src/features/companions/utils/companion-db.ts';
import { companionCases, outcome, type Outcome } from '#backend/src/features/companions/utils/screens.ts';
import { agent, agents } from '#backend/src/features/agents/index.ts';
import { schema } from '#backend/src/features/tasks/index.ts';
import { nav, overview } from '#backend/src/features/overview/index.ts';
import type { Companion } from '#backend/src/features/companions/utils/view.ts';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { COMPANION, iso, NOW, OTHER } from '#tests/backend/support/hub/fixtures.ts';
import {
  editCluster,
  get,
  post,
  proved,
  refusal,
  testHub,
  viewAs,
  type TestHub,
} from '#tests/backend/support/hub/harness.ts';

const { ledgerItems, tasks, thread } = schema;

type Json = Record<string, unknown>;
type Card = typeof tasks.$inferInsert;
const SARA = proved('sara@example.com');

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

const local = (): ReturnType<typeof viewAs> => viewAs(t);
const act = (name: string, what: string, b: Json = {}): Promise<string> =>
  actions.companion(t.hub, local().ctx, name, what, b);

const COPY = { ch: 'D0OWNER', ts: '2.1', md: '📋 Sara' };

function card(id: string, at: number, over: Partial<Card> = {}): Card {
  return {
    id,
    title: id,
    kind: 'task',
    status: 'done',
    party: 'colleague',
    phase: 'answered',
    createdMs: Date.parse(iso(at)),
    updatedMs: at * SECOND_MS,
    case: JSON.stringify({ head: 'own', mode: 'private', copy: COPY, private: COPY }), // a case with its copy thread
    ...over,
  };
}

// A companion database of these rows in its own folder.
function companionDb(
  name: string,
  rows: { tasks: Card[]; items?: (typeof ledgerItems.$inferInsert)[]; lines?: (typeof thread.$inferInsert)[] },
): void {
  const made = emptyCompanionDb(join(t.env.companions, name, 'companion.db'));
  try {
    for (const r of rows.tasks) made.db.insert(tasks).values(r).run();
    for (const r of rows.items ?? []) made.db.insert(ledgerItems).values(r).run();
    for (const r of rows.lines ?? []) made.db.insert(thread).values(r).run();
  } finally {
    made.close();
  }
}

describe('what the hub derives', () => {
  test("a pull's outcome", () => {
    const pull = (review: Json | null, draft = false): Json => ({ draft, review });
    const done = (counts: Json = {}): Json => ({ status: 'done', counts: Object.keys(counts).length ? counts : null });
    const cases: [Json, Outcome][] = [
      [pull(null), 'unreviewed'],
      [pull(null, true), 'draft'],
      [pull({ status: 'queued' }), 'reviewing'],
      [pull({ status: 'working' }), 'reviewing'],
      [pull({ status: 'waiting' }), 'reviewing'],
      [pull({ status: 'paused' }), 'reviewing'], // a usage limit: T3 resumes it
      [pull({ status: 'failed' }), 'failed'],
      [pull({ status: 'stopped' }), 'failed'],
      [pull(done()), 'clean'],
      [pull(done({ findings: 0, blocking: 0, open: 0, open_blocking: 0 })), 'clean'],
      [pull(done({ findings: 2 })), 'findings'],
      [pull(done({ open: 1 })), 'findings'],
      [pull(done({ findings: 2, blocking: 1 })), 'blocking'],
      [pull(done({ open: 1, open_blocking: 1 })), 'blocking'],
      [pull(done(), true), 'clean'], // reviewed: a draft's review still counts
    ];
    for (const [p, want] of cases) expect([p, outcome(p)]).toEqual([p, want]);
  });

  test('cases needing you, and open', () => {
    companionDb('casework', {
      tasks: [
        card('ask', NOW - 10, { phase: 'waiting_answer' }), // asked you a question
        card('item', NOW - 20), // answered, but an item waits on you
        card('work', NOW - 30, { phase: 'working' }),
        card('fill', NOW - 40, { party: 'errand', copiedN: 2, copiedTotal: 5 }), // its DM copy still filling
        card('clear', NOW - 50, { clearingN: 10, clearingTotal: 40 }), // an old copy being deleted
        card('copied', NOW - 60, { copiedN: 5, copiedTotal: 5 }),
        card('done', NOW - 70),
        card('mine', NOW - 5, { party: 'owner', phase: 'working' }), // not a case: your own task
      ],
      items: [
        {
          id: 'item#1',
          taskId: 'item',
          seq: 1,
          kind: 'approval',
          state: 'awaiting_owner',
          atMs: NOW * SECOND_MS,
          updatedMs: NOW * SECOND_MS,
        },
      ],
    });
    const db = t.hub.companions.db('casework');
    const all = db.cases('all', 25);
    expect(all.counts).toEqual({ you: 2, open: 5, all: 7 });
    const shown = {
      you: db.cases('you', 25).cases.map((c) => c.id),
      open: db.cases('open', 25).cases.map((c) => c.id),
    };
    expect(shown).toEqual({ you: ['ask', 'item'], open: ['ask', 'item', 'work', 'fill', 'clear'] });
    expect(all.cases.map((c) => c.id)).toEqual(['ask', 'item', 'work', 'fill', 'clear', 'copied', 'done']);
    expect(db.cases('all', 0).cases).toEqual([]);
    // each case says which filters have it, as the page marks it
    const rows = (companionCases(local(), 'casework', 'all', 25) as { cases: Json[] }).cases;
    expect(new Set(rows.filter((c) => c['open']).map((c) => c['id']))).toEqual(new Set(shown.open));
    expect(new Set(rows.filter((c) => c['needsYou']).map((c) => c['id']))).toEqual(new Set(shown.you));
  });

  test('a case beyond the newest cards can be copied again', async () => {
    editCluster(t, (conf) => {
      (conf['companions'] as Json[]).push({ name: 'window', display_name: 'Window', agent: 'admin' });
    });
    const newer = Array.from({ length: TASKS_SHOWN }, (_, i) => card(`n${i}`, NOW - i));
    companionDb('window', {
      tasks: [card('old', NOW - 4000), ...newer],
      lines: [{ id: 'old|1.1', task: 'old', at: NOW - 5000, ts: '1.1', text: 'hi' }],
    });
    await act('window', 'remirror', { task: 'old' }); // the Cases tab pages past the companion page's newest cards
    expect(t.background.asks).toEqual([['window', { type: 'remirror', task: 'old' }]]);
  });

  test('stop asks the companion to stop a running task, and nothing else', async () => {
    companionDb('window', {
      tasks: [card('busy', NOW, { status: 'working' }), card('over', NOW - 10)],
    });
    editCluster(t, (conf) => {
      (conf['companions'] as Json[]).push({ name: 'window', display_name: 'Window', agent: 'admin' });
    });
    expect(await refusal(act('window', 'stop', { task: 'nope' }))).toContain('not there any more');
    expect(await refusal(act('window', 'stop', { task: 'over' }))).toContain('not running');
    expect(await act('window', 'stop', { task: 'busy' })).toContain('Stopping it');
    expect(t.background.asks).toEqual([['window', { type: 'stop', task: 'busy' }]]);
    t.background.unreachable = true; // the companion is restarting: the tap says so, and the stop stays queued to retry
    expect(await act('window', 'stop', { task: 'busy' })).toContain('keeps trying');
    expect(t.background.asks.at(-1)).toEqual(['window', { type: 'stop', task: 'busy' }]);
  });

  test('copy again is offered on a case with a copy, and refused with why on an errand', async () => {
    editCluster(t, (conf) => {
      (conf['companions'] as Json[]).push({ name: 'window', display_name: 'Window', agent: 'admin' });
    });
    const errand = JSON.stringify({ head: 'errand', mode: 'private', copy: null, private: COPY });
    companionDb('window', {
      tasks: [
        card('shared', NOW),
        card('errand', NOW - 10, { kind: 'errand', party: 'errand', case: errand }),
        card('own', NOW - 20, { party: 'owner', case: null, status: 'working' }),
      ],
      lines: ['shared', 'errand'].map((task) => ({ id: `${task}|1.1`, task, at: NOW - 5000, ts: '1.1', text: 'hi' })),
    });
    const [shared, gone, own] = ['shared', 'errand', 'own'].map((id) => t.hub.companions.db('window').task(id)?.[0]);
    expect(shared?.capabilities.copyAgain).toEqual({ ok: true });
    expect(gone?.capabilities.copyAgain.ok).toBe(false);
    expect(own?.capabilities.copyAgain.ok).toBe(false);
    expect(own?.capabilities.stop).toEqual({ ok: true });
    expect(await refusal(act('window', 'remirror', { task: 'errand' }))).toContain('answered in the sender');
    expect(await refusal(act('window', 'remirror', { task: 'own' }))).toContain('Only a case');
    expect(t.background.asks).toEqual([]); // nothing was queued for either
    await act('window', 'remirror', { task: 'shared' });
    expect(t.background.asks).toEqual([['window', { type: 'remirror', task: 'shared' }]]);
  });

  test("a companion's refusal of an ask is the reason the tap shows, whatever the ask", async () => {
    t.background.refusing = 'The chat app did not take it.';
    expect(await refusal(act(COMPANION, 'pulls', {}))).toContain('did not take it');
    expect(await refusal(act(COMPANION, 'channels', {}))).toContain('did not take it');
    expect(await refusal(act(COMPANION, 'test', { app: 'slack' }))).toContain('did not take it');
    expect(await refusal(act(COMPANION, 'remirror', { task: 't1' }))).toContain('did not take it');
    expect(await refusal(act(COMPANION, 'poll', { poll: 'p1', close: true }))).toContain('did not take it');
    t.background.refusing = '';
  });

  test('an ask the hub could not queue says it could not reach the companion, whatever the ask', async () => {
    t.background.down = true;
    expect(await refusal(act(COMPANION, 'pulls', {}))).toBe("Couldn't reach Scout: try again.");
    expect(await refusal(act(COMPANION, 'remirror', { task: 't1' }))).toBe("Couldn't reach Scout: try again.");
    expect(await refusal(act(COMPANION, 'stop', { task: 't1' }))).toBe("Couldn't reach Scout: try again.");
    expect(t.background.asks).toEqual([]); // nothing was queued
    t.background.down = false;
  });

  test('a long thread shows its newest lines, oldest first', () => {
    const lines = Array.from({ length: LINES_SHOWN + 5 }, (_, i) => ({
      id: `long|${i}`,
      task: 'long',
      at: (NOW - 1000 + i) * SECOND_MS,
      ts: String(i),
    }));
    companionDb('threads', { tasks: [card('long', NOW)], lines });
    const [only] = t.hub.companions.db('threads').cases('all', 25).cases;
    expect(only?.conversation.map((l) => l['ts'])).toEqual(
      Array.from({ length: LINES_SHOWN }, (_, i) => String(i + 5)),
    );
  });

  test('review, poll and copy-again check what they ask for', async () => {
    expect(await refusal(act(COMPANION, 'review', { pr: 'example/app#99' }))).toContain('not in the list any more');
    expect(await act(COMPANION, 'review', { pr: 'example/app#13' })).toContain('#13');
    expect(await refusal(act(COMPANION, 'poll', { poll: 'p9', close: true }))).toContain('not open');
    expect(await refusal(act(COMPANION, 'poll', { poll: 'p1' }))).toContain('Nothing to change');
    expect(await refusal(act(COMPANION, 'poll', { poll: 'p1', closes: Date.now() - MINUTE_MS }))).toContain(
      'in the future',
    );
    await act(COMPANION, 'poll', { poll: 'p1', multiple: 1, close: true });
    expect(await refusal(act(COMPANION, 'remirror', { task: 't2' }))).toContain('nothing to copy'); // no saved thread
    expect(await refusal(act(COMPANION, 'remirror', { task: 'nope' }))).toContain('not there any more');
    await act(COMPANION, 'remirror', { task: 't1' });
    expect(t.background.asks.map(([, a]) => a)).toEqual([
      { type: 'review', repo: 'example/app', number: 13 },
      { type: 'poll', poll: 'p1', multiple: true, close: true },
      { type: 'remirror', task: 't1' },
    ]);
  });
});

describe('how screens read', () => {
  test('list screens read each companion once', async () => {
    const read: string[] = [];
    const real = t.hub.companions.companion.bind(t.hub.companions);
    spyOn(t.hub.companions, 'companion').mockImplementation((name: string, detail?: boolean): Companion => {
      read.push(name);
      return real(name, detail);
    });
    const renders: Record<string, () => Promise<unknown>> = {
      nav: () => nav(local()),
      overview: () => overview(local()),
      agents: () => agents(local()),
      agent: () => agent(local(), 'admin'),
    };
    for (const [name, render] of Object.entries(renders)) {
      read.length = 0;
      await render();
      expect([name, [...read].sort()]).toEqual([name, [...new Set(read)].sort()]);
      expect(read).toContain(COMPANION);
    }
    read.length = 0;
    await nav(viewAs(t, 'sara@example.com'));
    expect(read).toEqual([OTHER]); // never someone else's
  });

  test('a companion named like a part of the page breaks nothing', async () => {
    editCluster(t, (conf) => {
      (conf['companions'] as Json[]).push({ name: 'ask', display_name: 'Ask', agent: 'admin' });
    });
    expect((await post(t, `/api/companions/${OTHER}/ask`, { text: 'hi' }, SARA)).status).toBe(200); // her ask box
    expect((await get(t, '/api/companions/ask', SARA)).status).toBe(403); // and admin's companion "ask" stays admin's
    expect((await post(t, '/api/companions/ask/restart', {}, SARA)).status).toBe(403);
    const menu = (await get(t, '/api/nav', SARA)).json as { agents: unknown };
    expect(JSON.stringify(menu.agents)).not.toContain('ask');
  });

  test("every route but the shell's needs a display key", () => {
    const open = t.hub.hub.routes.filter((r) => r.keys.length === 0).map((r) => r.pattern.source);
    // search is the shell's too: it reads only what each companion's own scope shows; chat-apps is the registry's facts;
    // t3-apps lists only the viewer's own agents; t3/thread names a chat only of the viewer's own agents and companions
    const shell = [
      '^/api/nav$',
      '^/api/overview$',
      '^/api/now$',
      '^/api/search$',
      '^/api/chat-apps$',
      '^/api/t3-apps$',
      '^/api/t3/thread$',
    ];
    expect(new Set(open)).toEqual(new Set(shell.map((p) => new RegExp(p).source)));
  });

  test('only the display feature decides what is shown', () => {
    const src = 'apps/backend/src/';
    const files = importGraph(REPO)
      .reach([`${src}entry/hub.ts`])
      .filter((f) => f.startsWith(src) && f.endsWith('.ts'))
      .map((f) => f.slice(src.length));
    for (const f of files) {
      if (f.startsWith('features/display/')) continue;
      const code = readFileSync(join(REPO, src, f), 'utf8');
      expect([f, /\bvisible\(|\bsees(Companion|Agent)?\(|\binScope\(/.test(code)]).toEqual([f, false]);
    }
  });
});
