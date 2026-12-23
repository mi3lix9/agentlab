// The issues' pure helpers: a field's value checked and said, a closed issue's window and pages, relations, the status an
// issue takes on another board, held jobs, the search index's SQL, a link's columns and an issue's key.
import { describe, expect, test } from 'bun:test';
import { SQLiteDialect } from 'drizzle-orm/sqlite-core';
import { Effect } from 'effect';
import { DocketJobs, HeldJobs, heldJobs, type DocketJobsApi } from '#backend/src/core/docket-jobs.ts';
import type { IssueRow } from '#backend/src/features/issues/utils/types.ts';
import {
  CLOSED_DAYS,
  DAY_MS,
  closedAt,
  closedBefore,
  closedIds,
  countsOf,
  pageStart,
  versionOf,
} from '#backend/src/features/issues/utils/board-view.ts';
import { checkedPlain, isIssueId, said } from '#backend/src/features/issues/utils/fields.ts';
import { keyOf, splitKey } from '#backend/src/features/issues/utils/history.ts';
import { identifier } from '#backend/src/features/issues/utils/identifier.ts';
import { emptyLink, linkColumns, linkOf, nextRev, NO_LINK } from '#backend/src/features/issues/utils/linear.ts';
import { statusIn } from '#backend/src/features/issues/utils/move.ts';
import { githubPr, prOf } from '#backend/src/features/issues/utils/pr.ts';
import { INVERSE, liveRelation } from '#backend/src/features/issues/utils/relations.ts';
import { dueMs } from '#backend/src/features/issues/utils/rows.ts';
import { searchMatch } from '#backend/src/features/issues/utils/search.ts';

const issue = (fields: Record<string, unknown>) => ({ id: 'a', entered: 0, linearSeen: 0, ...fields }) as IssueRow;

describe('fields', () => {
  test('a title is one line of at most 300 characters, and never empty', () => {
    expect(checkedPlain('title', '  Fix\nthe   login ', 'off')).toEqual({ value: 'Fix the login' });
    expect(checkedPlain('title', 'x'.repeat(400), 'off')).toEqual({ value: 'x'.repeat(300) });
    expect(checkedPlain('title', '   ', 'off')).toEqual({ problem: 'An issue needs a title.' });
  });

  test('a priority is 0 to 4', () => {
    expect(checkedPlain('priority', 2, 'off')).toEqual({ value: 2 });
    expect(checkedPlain('priority', 5, 'off')).toHaveProperty('problem');
    expect(checkedPlain('priority', '2', 'off')).toHaveProperty('problem');
  });

  test('labels are unique by case, sorted, and at most 30', () => {
    expect(checkedPlain('labels', ['Zed', 'api', 'API', ' ui '], 'off')).toEqual({ value: ['api', 'ui', 'Zed'] });
    expect(checkedPlain('labels', 'api', 'off')).toEqual({ value: [] });
    const many = Array.from({ length: 40 }, (_, i) => `l${String(i).padStart(2, '0')}`);
    expect((checkedPlain('labels', many, 'off') as { value: string[] }).value).toHaveLength(30);
  });

  test('a due day is YYYY-MM-DD or empty', () => {
    expect(checkedPlain('due', '2026-12-31', 'off')).toEqual({ value: '2026-12-31' });
    expect(checkedPlain('due', '', 'off')).toEqual({ value: '' });
    expect(checkedPlain('due', '31/12/2026', 'off')).toHaveProperty('problem');
    expect(dueMs('2026-12-31')).toBe(Date.UTC(2026, 11, 31));
    expect(dueMs('')).toBeNull();
  });

  test('an estimate is on the board’s scale, or none', () => {
    expect(checkedPlain('estimate', null, 'fibonacci')).toEqual({ value: null });
    expect(checkedPlain('estimate', 3, 'fibonacci')).toEqual({ value: 3 });
    expect(checkedPlain('estimate', 4, 'fibonacci')).toHaveProperty('problem');
    expect(checkedPlain('estimate', 1, 'off')).toHaveProperty('problem');
  });

  test('fields checked against the board come through as they are', () => {
    expect(checkedPlain('assignee', null, 'off')).toEqual({ value: null });
    expect(checkedPlain('parent', 'abc', 'off')).toEqual({ value: 'abc' });
  });

  test('a value reads as one line of the history', () => {
    expect(said(null)).toBe('');
    expect(said(['a', 'b'])).toBe('a, b');
    expect(said({ kind: 'person', email: 'sara@x.dev' })).toBe('sara@x.dev');
    expect(said({ kind: 'agent', agent: 'sara', companion: 'reviewer' })).toBe('sara/reviewer');
    expect(said({ kind: 'agent', agent: 'sara' })).toBe('sara');
    expect(said('0123456789abcdef', 'Parent')).toBe('Parent');
    expect(said('x'.repeat(300))).toHaveLength(200);
    expect(said(true)).toBe('');
  });

  test('an issue id is sixteen hex digits', () => {
    expect(isIssueId('0123456789abcdef')).toBe(true);
    expect(isIssueId('0123456789abcde')).toBe(false);
    expect(isIssueId(12)).toBe(false);
  });
});

describe('a board’s closed issues', () => {
  test('closed when it came into its status, or when Linear last changed it if that was sooner', () => {
    expect(closedAt(issue({ entered: 500, linearSeen: 0 }))).toBe(500);
    expect(closedAt(issue({ entered: 500, linearSeen: 300 }))).toBe(300);
    expect(closedAt(issue({ entered: 500, linearSeen: 900 }))).toBe(500);
  });

  test('a page starts at the window, or after the issue it names', () => {
    expect(pageStart('', 100 * DAY_MS)).toEqual([(100 - CLOSED_DAYS) * DAY_MS, '']);
    expect(pageStart('1234:abc:def', 0)).toEqual([1234, 'abc:def']);
  });

  test('the closed ones before a point come newest first, ties by id', () => {
    const closed = [
      issue({ id: 'a', entered: 10 }),
      issue({ id: 'b', entered: 20 }),
      issue({ id: 'c', entered: 20 }),
      issue({ id: 'd', entered: 30 }),
    ];
    expect(closedBefore(closed, 30, 'd').map((c) => c.issue.id)).toEqual(['c', 'b', 'a']);
    expect(closedBefore(closed, 20, 'c').map((c) => c.issue.id)).toEqual(['b', 'a']);
  });

  test('closed statuses are those of a closed type', () => {
    const ids = closedIds([
      { id: 's1', type: 'started' },
      { id: 's2', type: 'completed' },
      { id: 's3', type: 'canceled' },
    ]);
    expect([...ids].sort()).toEqual(['s2', 's3']);
  });

  test('counts: open, by role, and waiting on a person', () => {
    const statuses = [
      { id: 'r', type: 'unstarted', role: 'ready' },
      { id: 'w', type: 'started', role: 'working' },
      { id: 'v', type: 'started', role: 'review' },
      { id: 'd', type: 'completed', role: 'done' },
    ] as Parameters<typeof countsOf>[0];
    const live = [
      { id: '1', board: 'b1', status: 'r', asks: false },
      { id: '2', board: 'b1', status: 'w', asks: false },
      { id: '3', board: 'b1', status: 'v', asks: true },
      { id: '4', board: 'b1', status: 'd', asks: false },
    ];
    expect(countsOf(statuses, live, new Map())).toEqual({ open: 3, ready: 1, working: 1, review: 1, waiting: 1 });
  });

  test('a view’s version changes with what it shows, and not otherwise', () => {
    expect(versionOf({ a: 1 }, 5)).toBe(versionOf({ a: 1 }, 5));
    expect(versionOf({ a: 1 }, 5)).not.toBe(versionOf({ a: 2 }, 5));
    expect(versionOf({ a: 1 }, 5)).not.toBe(versionOf({ a: 1 }, 6));
  });
});

describe('relations', () => {
  test('a relation counts unless removed here or an issue of Linear’s related to itself', () => {
    const row = (f: Record<string, unknown>) =>
      ({ gone: false, issue: 'a', to: 'b', ...f }) as Parameters<typeof liveRelation>[0];
    expect(liveRelation(row({}))).toBe(true);
    expect(liveRelation(row({ gone: true }))).toBe(false);
    expect(liveRelation(row({ to: 'a' }))).toBe(false);
    expect(liveRelation(row({ to: '' }))).toBe(true);
    expect(INVERSE.blocks).toBe('blocked_by');
    expect(INVERSE.related).toBe('related');
  });
});

describe('moving to another board', () => {
  const all = [
    { id: '1', role: 'backlog', type: 'backlog' },
    { id: '2', role: 'ready', type: 'unstarted' },
    { id: '3', role: '', type: 'unstarted' },
    { id: '4', role: 'done', type: 'completed' },
  ] as Parameters<typeof statusIn>[1];
  const was = (role: string, type: string) => ({ role, type }) as Parameters<typeof statusIn>[0];

  test('the status of its role, else of its type, else Backlog', () => {
    expect(statusIn(was('ready', 'unstarted'), all)?.id).toBe('2');
    expect(statusIn(was('review', 'unstarted'), all)?.id).toBe('2');
    expect(statusIn(was('', 'completed'), all)?.id).toBe('4');
    expect(statusIn(was('', 'canceled'), all)?.id).toBe('1');
    expect(statusIn(undefined, all)?.id).toBe('1');
    expect(statusIn(was('', 'canceled'), all.slice(1))).toBeUndefined();
  });
});

describe('held jobs', () => {
  function recorded() {
    const calls: string[] = [];
    const real = {
      dispatch: () => Effect.sync(() => void calls.push('dispatch')),
      notify: () => Effect.sync(() => void calls.push('notify')),
      linearPush: () => Effect.sync(() => void calls.push('push')),
      linearImport: () =>
        Effect.sync(() => {
          calls.push('import');
          return 'import-b';
        }),
      ofIssue: () =>
        Effect.sync(() => {
          calls.push('read');
          return [];
        }),
      undoMerge: () =>
        Effect.sync(() => {
          calls.push('undo');
          return true;
        }),
    } as unknown as DocketJobsApi;
    return { calls, jobs: DocketJobs.make(real) };
  }

  test('what changes something waits for `send`, and what reads or imports goes at once', async () => {
    const { calls, jobs } = recorded();
    const held = heldJobs();
    await Effect.runPromise(
      Effect.gen(function* queued() {
        yield* jobs.dispatch({} as Parameters<DocketJobsApi['dispatch']>[0]);
        yield* jobs.linearPush('b', 'i');
        yield* jobs.linearImport('b', 'p');
        yield* jobs.ofIssue('i');
      }).pipe(Effect.provideService(HeldJobs, held.held)),
    );
    expect(calls).toEqual(['import', 'read']);
    await Effect.runPromise(held.send);
    expect(calls).toEqual(['import', 'read', 'dispatch', 'push']);
  });

  test('an undo answers at once, as done', async () => {
    const { calls, jobs } = recorded();
    const held = heldJobs();
    const undone = await Effect.runPromise(jobs.undoMerge('r').pipe(Effect.provideService(HeldJobs, held.held)));
    expect(undone).toBe(true);
    expect(calls).toEqual([]);
    await Effect.runPromise(held.send);
    expect(calls).toEqual(['undo']);
  });

  test('a fiber holds none until it is given some', async () => {
    const held = heldJobs();
    const current = Effect.gen(function* current() {
      return yield* HeldJobs;
    });
    expect(await Effect.runPromise(current)).toBeUndefined();
    expect(await Effect.runPromise(Effect.provideService(current, HeldJobs, held.held))).toBe(held.held);
  });
});

describe('search', () => {
  test('three letters or more go through the index, fewer by a scan of it', () => {
    const dialect = new SQLiteDialect();
    const through = dialect.sqlToQuery(searchMatch('oauth'));
    const scan = dialect.sqlToQuery(searchMatch('au'));
    expect(through.sql).toContain('match');
    expect(through.params).toEqual(['"oauth"']);
    expect(scan.sql).toContain('like');
    expect(scan.sql).not.toContain('match');
    expect(scan.params).toEqual(['%au%', '%au%', '%au%']);
    expect(dialect.sqlToQuery(searchMatch('a"b%')).params).toEqual(['"a""b%"']);
    expect(dialect.sqlToQuery(searchMatch('5%')).params[0]).toBe('%5\\%%');
  });
});

describe('who made a change', () => {
  test('a key as given, or of an actor', () => {
    expect(keyOf('pipeline')).toBe('pipeline');
    expect(keyOf({ kind: 'person', email: 'sara@x.dev' })).toBe('person:sara@x.dev');
  });

  test('a key by its kind', () => {
    expect(splitKey('person:sara@x.dev')).toEqual({ kind: 'person', rest: 'sara@x.dev' });
    expect(splitKey('agent:sara/reviewer')).toEqual({ kind: 'agent', rest: 'sara/reviewer' });
    expect(splitKey('linear:u1')).toEqual({ kind: 'linear', rest: 'u1' });
    expect(splitKey('pipeline')).toEqual({ kind: 'word', rest: 'pipeline' });
  });
});

describe('the key and the link of an issue', () => {
  test('Linear’s key when it is synced, else the board’s and the number', () => {
    expect(identifier({ key: 'ENG' }, { number: 73 })).toBe('ENG-73');
    expect(identifier({ key: 'ENG' }, { number: 73, linearKey: 'LIN-5514' })).toBe('LIN-5514');
    expect(identifier({ key: 'ENG' }, { number: 73, linearKey: '' })).toBe('ENG-73');
  });

  test('a link with nothing in it is empty, and its columns say so', () => {
    expect(emptyLink(NO_LINK)).toBe(true);
    expect(emptyLink({ ...NO_LINK, linearKey: 'LIN-1' })).toBe(false);
    expect(linkOf(null)).toEqual(NO_LINK);
    expect(linkColumns(NO_LINK, 3)).toMatchObject({ linearId: null, sync: 'ok', rev: 3, assigneeId: null });
    expect(nextRev(3)).toBe(4);
  });

  test('a pull request among the links by its URL and Linear’s metadata', () => {
    expect(githubPr('https://example.com/x/y/pull/1')).toBeUndefined();
    expect(githubPr('https://github.com/acme/web/pull/12')).toMatchObject({ repo: 'acme/web', number: 12 });
    expect(prOf('https://github.com/acme/web/pull/12', { status: 'merged' })?.state).toBe('merged');
    expect(prOf('https://github.com/acme/web/pull/12', { draft: true })?.state).toBe('draft');
    expect(prOf('https://example.com', null)).toBeNull();
  });
});
