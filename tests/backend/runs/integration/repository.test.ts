import { afterEach, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import type { Stage } from '@agentlab/core/docket-model';
import { chats, runs } from '#tests/support/accounts/tables.ts';
import { dispatch, savedAt } from '#tests/support/accounts/world.ts';
import type { StoredFacts } from '#backend/src/features/runs/utils/facts.ts';
import { noChats, RunsRepository, type Binding, type RunChats } from '#backend/src/features/runs/index.ts';
import { Database, MIGRATIONS, type Db } from '#backend/src/core/database.ts';
import { openMigrated } from '#tests/support/migrated.ts';

let open: { db: Db; close: () => void } | undefined;
afterEach(() => {
  open?.close();
  open = undefined;
});

function repo(): { db: Db; run: <A>(f: (r: RunsRepository['Service']) => Effect.Effect<A>) => A } {
  open = openMigrated(':memory:', MIGRATIONS.accounts);
  const { db } = open;
  const layer = RunsRepository.layer.pipe(Layer.provide(Database.layer(db)));
  return { db, run: (f) => Effect.runSync(RunsRepository.pipe(Effect.flatMap(f), Effect.provide(layer))) };
}

// A dispatch for the issue; a null id is a Docket before ids.
const issue = (id: string | null, identifier: string, board = 'b1') =>
  dispatch({
    issue: {
      ...dispatch().issue,
      ...(id === null ? {} : { id }),
      identifier,
      board: { id: board, key: 'ENG', name: 'Engineering' },
    },
  });

const binding = (c: Partial<RunChats>, atMs = 100): Binding => ({ chats: { ...noChats(), ...c }, atMs });

test('a run is read by the issue, board and project of its own JSON, and its stage is its snapshot', () => {
  const { db, run } = repo();
  const put = (
    runId: string,
    stage: Stage,
    dispatch: ReturnType<typeof issue>,
    facts: StoredFacts,
    updatedMs: number,
  ) =>
    db
      .insert(runs)
      .values({ runId, dispatch, saved: savedAt(stage), facts, updatedMs })
      .run();
  put('a', 'merged', issue('i1', 'ENG-1'), { project: 'app' }, 1);
  put('b', 'working', issue('i1', 'ENG-2'), { project: 'web' }, 2);
  put('c', 'working', issue('i2', 'ENG-3'), {}, 3);
  put('old', 'stopped', issue(null, 'ENG-9'), {}, 4);

  expect(run((r) => r.stageOf('b'))).toBe('working');
  expect(run((r) => r.stageOf('nobody'))).toBeUndefined();
  // Docket names an issue's runs: the run itself and the ones it lists
  const named = run((r) => r.ofIssue('b', { id: 'i1', board: 'b1', identifier: 'ENG-2' }, ['a']));
  expect(named.map((x) => x.runId)).toEqual(['b', 'a']);
  // a Docket before ids is matched by board and identifier
  const byName = run((r) => r.ofIssue('x', { id: undefined, board: 'b1', identifier: 'ENG-9' }, []));
  expect(byName.map((x) => x.runId)).toEqual(['old']);
  expect(run((r) => r.going()).toSorted()).toEqual(['b', 'c']);
  expect(run((r) => r.projectsOnBoard('c', 'b1'))).toEqual(['web', 'app']);
  const newest = run((r) => r.newestPerIssue());
  expect(newest.map((x) => x.runId)).toEqual(['old', 'c', 'b']);
});

test("a run's chats are bound in chats: each purpose once, a dropped one let go, read with the run", () => {
  const { db, run } = repo();
  db.insert(runs)
    .values({ runId: 'a', dispatch: issue('i1', 'ENG-1'), saved: savedAt('working'), facts: {}, updatedMs: 1 })
    .run();
  const save = (c: Partial<RunChats>, atMs?: number) => {
    run((r) => r.save('a', { updatedMs: 2 }, binding(c, atMs)));
  };

  save({ work: 't1' }, 10);
  expect(run((r) => r.row('a'))?.chats).toEqual({ work: 't1', plan: '', review: '' });
  expect(db.select().from(chats).where(eq(chats.threadId, 't1')).get()).toMatchObject({
    purpose: 'work',
    runId: 'a',
    createdMs: 10,
  });

  save({ work: 't1', review: 't2' }, 20);
  save({ work: 't3', plan: 't1' }, 30); // a new attempt: its plan is still in the first chat
  expect(run((r) => r.row('a'))?.chats).toEqual({ work: 't3', plan: 't1', review: '' });
  const rows = db.select().from(chats).orderBy(chats.threadId).all();
  expect(rows.map((c) => [c.threadId, c.purpose, c.runId, c.createdMs])).toEqual([
    ['t1', 'plan', 'a', 10], // kept as made, its purpose follows its use
    ['t2', 'review', null, 20], // let go of, not deleted
    ['t3', 'work', 'a', 30],
  ]);
  expect(run((r) => r.ofIssue('a', { id: 'i1', board: 'b1', identifier: 'ENG-1' }, []))[0]?.chats.work).toBe('t3');
  expect(run((r) => r.newestPerIssue())[0]?.chats.plan).toBe('t1');
});

test('a run that goes back to the chat of an over run takes it; a stale save of the over run does not take it back', () => {
  const { db, run } = repo();
  const put = (runId: string, stage: Stage) =>
    db
      .insert(runs)
      .values({ runId, dispatch: issue('i1', 'ENG-1'), saved: savedAt(stage), facts: {}, updatedMs: 1 })
      .run();
  put('first', 'working');
  run((r) => r.save('first', { updatedMs: 2 }, binding({ work: 't1' })));
  db.update(runs)
    .set({ saved: savedAt('stopped') })
    .where(eq(runs.runId, 'first'))
    .run();
  put('second', 'queued');

  run((r) => r.save('second', { updatedMs: 2 }, binding({ work: 't1' })));
  expect(run((r) => r.row('second'))?.chats.work).toBe('t1');
  expect(run((r) => r.row('first'))?.chats.work).toBe('');

  // first was read before, and is saved now: the chat stays with the run that is going
  run((r) => r.save('first', { updatedMs: 2 }, binding({ work: 't1' })));
  expect(run((r) => r.row('second'))?.chats.work).toBe('t1');
  expect(run((r) => r.row('first'))?.chats.work).toBe('');
});

test('a chat is kept when its run is gone', () => {
  const { db, run } = repo();
  db.insert(runs)
    .values({ runId: 'a', dispatch: issue('i1', 'ENG-1'), saved: savedAt('working'), facts: {}, updatedMs: 1 })
    .run();
  run((r) => r.save('a', { updatedMs: 2 }, binding({ work: 't1' })));
  db.delete(runs).where(eq(runs.runId, 'a')).run();
  expect(db.select().from(chats).where(eq(chats.threadId, 't1')).get()).toMatchObject({ runId: null });
});

test("a run's JSON is checked on write, and read through its schema: a row from before keeps its keys", () => {
  const { db } = repo();
  const bad = { ...savedAt('working'), stage: 'nowhere' } as unknown as ReturnType<typeof savedAt>;
  expect(() =>
    db
      .insert(runs)
      .values({ runId: 'a', dispatch: issue('i1', 'ENG-1'), saved: bad, facts: {}, updatedMs: 1 })
      .run(),
  ).toThrow();
  expect(db.select().from(runs).all()).toEqual([]);

  // a row written before a fact existed reads with what it had, and a key the code no longer knows is kept
  db.$client
    .query('insert into runs (run_id, dispatch, saved, facts, updated_ms) values (?, ?, ?, ?, ?)')
    .run(
      'old',
      JSON.stringify(issue('i1', 'ENG-1')),
      JSON.stringify(savedAt('working')),
      JSON.stringify({ project: 'app', held: 'kept' }),
      1,
    );
  expect(db.select().from(runs).get()?.facts).toEqual({ project: 'app', held: 'kept' });

  db.$client.query('update runs set facts = ?').run('{"project":3}');
  expect(() => db.select().from(runs).all()).toThrow();
});
