// A run keeps its issue by ids and reads the content from Docket where it uses it: the repository it picks, the plan
// chat's start and the review chat's start. A Docket that does not answer holds a run, never fails it; a dispatch
// from before (with the content in it) and a Docket from before the call both go on working.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import { toDocket } from '@agentlab/core/docket-link';
import { CallError } from '@agentlab/core';
import { Database } from '#backend/src/core/database.ts';
import { RunsRepository } from '#backend/src/features/runs/index.ts';
import { startRun } from '#backend/src/features/runs/utils/owner-events.ts';
import type { Brief, Dispatch } from '#backend/src/features/runs/utils/pipeline.ts';
import { Link, liveLayer } from '#backend/src/features/runs/utils/services.ts';
import { dispatch, loudLog, PLAN, PR, quietLog, World, type FullDispatch } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

async function world(): Promise<World> {
  const w = await World.open();
  worlds.push(w);
  return w;
}

const ID = 'issue-1';

// The dispatch as a Docket from before ids' calls sent it, with the issue's id: the content is in it.
function whole(over: Partial<FullDispatch> = {}, settings: Partial<Dispatch['settings']> = {}): FullDispatch {
  const d = dispatch(over, settings);
  return { ...d, issue: { ...d.issue, id: ID } };
}

// The same by ids and card alone, as a run keeps it once Docket has given its issue back.
function byIds(over: Partial<FullDispatch> = {}, settings: Partial<Dispatch['settings']> = {}): Dispatch {
  const { issue, ...rest } = whole(over, settings);
  return { ...rest, issue: { id: ID, identifier: issue.identifier, url: issue.url, board: { id: issue.board.id } } };
}

// What Docket has of the issue now.
function docketHas(w: World, over: Partial<Brief> = {}): void {
  w.link.issues[ID] = { ...whole().issue, ...over };
}

function stored(w: World): { issue: Record<string, unknown> } {
  return w.row('run1')?.dispatch as { issue: Record<string, unknown> };
}

function startPlanRow(w: World) {
  return w.outbox().find((r) => r.effect.effect === 'startPlan');
}

describe('a run that keeps its issue by ids', () => {
  test('the repository is picked, and the plan and review chats started, from what Docket says of the issue', async () => {
    const w = await world();
    w.repos = [
      { folder: 'app', github: 'acme/app' },
      { folder: 'shop', github: '' },
    ];
    w.files = { app: ['src/login.py'], shop: ['README.md'] };
    docketHas(w, { body: 'The login in src/login.py redirects twice.' });
    await w.do('start', startRun(byIds()));
    await w.look();
    expect(w.stage()).toBe('planning');
    expect(w.facts()?.picked).toContain('src/login.py');
    expect(w.link.asked).toContain(ID);
    const chat = w.t3.chat('t1');
    expect([chat.title, chat.tree]).toEqual(['AGE-1 Fix login', { branch: 'docket/age-1-fix-login' }]);
    expect(chat.message).toContain('> The login in src/login.py redirects twice.');
    expect(chat.message).toContain('(priority 2, board Agentlab)');
    expect(w.facts()?.branch).toBe('docket/age-1-fix-login');

    w.hand('t1', 'card.json', PLAN);
    await w.look();
    w.hand('t1', 'card.json', PR);
    await w.look();
    expect(w.stage()).toBe('reviewing');
    expect(w.t3.chat('t2').title).toBe('Review AGE-1 acme/app#12');
    expect(w.t3.chat('t2').message).toContain('for Docket issue AGE-1: "Fix login"');
  });

  test('a retitle before the run starts shows the issue as it is then; once the chat exists its title and branch stay', async () => {
    const w = await world();
    docketHas(w, { title: 'Fix signup' });
    await w.do('start', startRun(byIds()));
    await w.look();
    expect(w.t3.chat('t1').title).toBe('AGE-1 Fix signup');
    expect(w.facts()?.branch).toBe('docket/age-1-fix-signup');

    docketHas(w, { title: 'Something else entirely' });
    w.hand('t1', 'card.json', PLAN);
    await w.look();
    expect(w.stage()).toBe('working');
    expect(w.t3.chats).toHaveLength(1);
    expect(w.t3.chat('t1').title).toBe('AGE-1 Fix signup');
    expect(w.t3.sent('t1').at(-1)).toContain('on the branch docket/age-1-fix-signup');
    w.hand('t1', 'card.json', PR);
    await w.look();
    expect(w.t3.chat('t2').tree.base).toBe('docket/age-1-fix-signup'); // the review follows the branch kept
  });

  test('a Docket that does not answer holds a queued run, which goes on when it does: nothing is failed or dropped', async () => {
    const w = await world();
    docketHas(w);
    w.link.down = true;
    await w.do('start', startRun(byIds()));
    await w.later('10 minutes');
    expect(w.stage()).toBe('queued');
    expect(w.t3.chats).toEqual([]);
    w.link.down = false;
    await w.later('1 minute');
    expect(w.stage()).toBe('planning');
    expect(w.t3.chat('t1').title).toBe('AGE-1 Fix login');
  });

  test('the plan chat’s start is tried again for as long as Docket does not answer, never holding the run, then starts', async () => {
    const w = await world();
    docketHas(w);
    await w.do('start', startRun(byIds({}, { repo: 'app' }))); // the board names the repository: no read to queue it
    w.link.down = true; // Docket goes away before the chat's start is tried
    await w.later('12 minutes'); // past the tries a refusing T3 holds a run after (RETRY_S)
    expect(w.stage()).toBe('planning');
    expect(w.t3.chats).toEqual([]);
    expect(startPlanRow(w)).toMatchObject({ state: 'pending' });
    expect(startPlanRow(w)?.tries).toBeGreaterThan(6);
    expect(startPlanRow(w)?.why).toContain('issue');
    w.link.down = false;
    await w.later('5 minutes');
    expect(w.t3.chat('t1').title).toBe('AGE-1 Fix login');
    expect(startPlanRow(w)?.state).toBe('done');
  });

  test('Docket has no issue to give and the run kept none: the run fails and says to start the card again', async () => {
    const w = await world();
    await w.do('start', startRun(byIds({}, { repo: 'app' })));
    await w.later('1 minute');
    expect(w.stage()).toBe('failed');
    expect(w.facts()?.ended).toContain('Docket has no issue to give for this run');
    expect(w.t3.chats).toEqual([]);

    const picking = await world();
    await picking.do('start', startRun(byIds()));
    await picking.later('1 minute');
    expect(picking.stage()).toBe('failed');
    expect(picking.facts()?.ended).toContain('Docket has no issue to give for this run');
  });

  test('an agent newer than its Docket: a dispatch that holds the issue is what the run reads, nothing is let go of', async () => {
    const w = await world();
    w.link.noIssueCall = true;
    await w.do('start', startRun(whole()));
    await w.look();
    expect(w.stage()).toBe('planning');
    expect(w.t3.chat('t1').title).toBe('AGE-1 Fix login');
    expect(stored(w).issue).toMatchObject({ title: 'Fix login', body: 'The login redirects twice.' });
  });
});

describe('a dispatch that still holds the issue (an agent from before, or a run before this one)', () => {
  test('Docket’s answer is read first, and the dispatch lets go of the content it held', async () => {
    const w = await world();
    docketHas(w, { title: 'Fix signup' });
    await w.do('start', startRun(whole()));
    expect(stored(w).issue).toMatchObject({ title: 'Fix login' });
    await w.look();
    expect(w.t3.chat('t1').title).toBe('AGE-1 Fix signup');
    expect(Object.keys(stored(w).issue).toSorted()).toEqual(['board', 'id', 'identifier', 'url']);
    expect(stored(w).issue['board']).toEqual({ id: 'b1' });
  });

  test('with Docket down it starts on what it holds, without waiting', async () => {
    const w = await world();
    w.link.down = true;
    await w.do('start', startRun(whole()));
    await w.look();
    expect(w.stage()).toBe('planning');
    expect(w.t3.chat('t1').title).toBe('AGE-1 Fix login');
    expect(stored(w).issue['title']).toBe('Fix login');
  });

  test('an issue without an id (a Docket before ids) is never asked for and keeps its content', async () => {
    const w = await world();
    await w.do('start', startRun(dispatch()));
    await w.look();
    expect(w.stage()).toBe('planning');
    expect(w.link.asked).toEqual([]);
    expect(stored(w).issue['title']).toBe('Fix login');
  });

  test('a run with a chat and no branch fact keeps the title its branch is read from; with the branch kept it lets go', async () => {
    const w = await world();
    docketHas(w);
    await w.do('start', startRun(whole()));
    await w.look();
    expect(stored(w).issue['title']).toBeUndefined(); // let go once Docket gave it back, before the chat
    const again = await world();
    again.link.noIssueCall = true;
    await again.do('start', startRun(whole()));
    await again.look();
    again.deps.db.run(sql`update runs set facts = json_remove(facts, '$.branch')`);
    const trim = RunsRepository.use((repo) => repo.trimIssue('run1')).pipe(
      Effect.provide(RunsRepository.layer.pipe(Layer.provide(Database.layer(again.deps.db)))),
    );
    Effect.runSync(trim);
    expect(stored(again).issue['title']).toBe('Fix login');
    again.deps.db.run(sql`update runs set facts = json_set(facts, '$.branch', 'docket/age-1-fix-login')`);
    Effect.runSync(trim);
    expect(stored(again).issue['title']).toBeUndefined();
    expect(stored(again).issue['id']).toBe(ID);
  });
});

describe('the link call', () => {
  const liveWith = (w: World, issue: (input: { id: string }) => Promise<{ issue: Brief | null }>) => {
    const deps = { ...w.deps, link: () => ({ issue }) as never };
    return Effect.provide(
      Link.use((link) => link.issue(ID)),
      liveLayer(deps),
    );
  };

  test('a Docket from before it answers 404: the run reads that as none; a Docket that answers gives the issue', async () => {
    const w = await world();
    const brief = { ...whole().issue };
    expect(await Effect.runPromise(liveWith(w, () => Promise.resolve({ issue: brief })))).toEqual(brief);
    expect(await Effect.runPromise(liveWith(w, () => Promise.resolve({ issue: null })))).toBeUndefined();
    const missing = () => Promise.reject(new CallError(404, 'no call issue', ''));
    expect(await Effect.runPromise(liveWith(w, missing))).toBeUndefined();
    expect(toDocket.issue.path).toBe('issue');
  });
});
