// The issues' tables: an issue saved and found by its id, number, key and Linear id, its labels by name, the full-text
// search, history, relations, links, followers and the link to Linear that rides on it.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import { Database, MIGRATIONS, openDatabase } from '#backend/src/core/database.ts';
import { IssuesRepository } from '#backend/src/features/issues/index.ts';
import { NO_LINK } from '#backend/src/features/issues/utils/linear.ts';
import type { IssueRow } from '#backend/src/features/issues/utils/types.ts';

const opened = openDatabase('', MIGRATIONS.docket);
IssuesRepository.indexSearch(opened.db.$client, false);
afterAll(() => {
  opened.close();
});

const SARA = 'sara@example.com';
const sqlite = opened.db.$client;

// A team board and two statuses of it, and nothing else.
beforeEach(() => {
  for (const table of ['issues', 'boards']) sqlite.run(`delete from ${table}`);
  sqlite.run(
    `insert into boards (id, kind, key, name, owner, created_ms) values ('b1', 'team', 'ENG', 'Engineering', ?, 1)`,
    [SARA],
  );
  sqlite.run(
    `insert into statuses (id, board, name, type, color, position, role, linear)
     values ('s1', 'b1', 'Todo', 'unstarted', '#000', 1, 'ready', ''), ('s2', 'b1', 'Done', 'completed', '#000', 2, 'done', '')`,
  );
  sqlite.run(
    `insert into labels (id, board, name, color) values ('l1', 'b1', 'api', '#111'), ('l2', 'b1', 'ui', '#222')`,
  );
});

function run<A>(use: (repo: IssuesRepository['Service']) => Effect.Effect<A>): A {
  const layer = IssuesRepository.layer.pipe(Layer.provide(Database.layer(opened.db)));
  return Effect.runSync(Effect.flatMap(Effect.service(IssuesRepository), use).pipe(Effect.provide(layer)));
}

const row = (id: string, fields: Partial<IssueRow> = {}): IssueRow => ({
  id,
  board: 'b1',
  number: 1,
  title: `Issue ${id}`,
  body: '',
  status: 's1',
  position: 1,
  priority: 0,
  estimate: null,
  creator: { kind: 'person', email: SARA },
  part: '',
  approved: null,
  archived: false,
  created: 1,
  updated: 1,
  entered: 1,
  project: '',
  due: '',
  parent: '',
  assignee: null,
  start: null,
  labels: [],
  cycle: null,
  milestone: null,
  ...NO_LINK,
  ...fields,
});

describe('an issue', () => {
  test('saved with its labels, and found by its id, number and key', () => {
    run((repo) =>
      Effect.gen(function* body() {
        yield* repo.insert(row('i1', { number: 7, labels: ['api'] }), ['l1']);
        const found = yield* repo.byId('i1');
        expect(found).toMatchObject({ id: 'i1', number: 7, labels: ['api'], assignee: null, due: '', parent: '' });
        expect((yield* repo.numbered('b1', 7))?.id).toBe('i1');
        expect(yield* repo.numbered('b1', 8)).toBeUndefined();
        expect(yield* repo.hasKey('b1', 'ENG-7')).toBe(false);
        expect(yield* repo.byId('nope')).toBeUndefined();
        expect(yield* repo.boardOf('i1')).toBe('b1');
        expect(yield* repo.count('b1')).toBe(1);
      }),
    );
  });

  test('its assignee, due day, parent and pending start come back as they went in', () => {
    run((repo) =>
      Effect.gen(function* body() {
        yield* repo.insert(row('p', { number: 1 }), []);
        yield* repo.insert(
          row('c', {
            number: 2,
            assignee: { kind: 'agent', agent: 'sara', companion: 'reviewer' },
            due: '2026-12-31',
            parent: 'p',
            start: {
              state: 'ask',
              by: 'person:sara@example.com',
              at: 5,
              why: 'needs a yes',
              about: { reason: 'text', who: '' },
            },
          }),
          [],
        );
        const c = yield* repo.byId('c');
        expect(c).toMatchObject({
          assignee: { kind: 'agent', agent: 'sara', companion: 'reviewer' },
          due: '2026-12-31',
          parent: 'p',
          start: { state: 'ask', why: 'needs a yes', about: { reason: 'text', who: '' } },
        });
        expect(yield* repo.parentOf('c')).toBe('p');
        expect(yield* repo.childrenOf('p')).toEqual(['c']);
        expect(yield* repo.hasOpenFor('b1', 'sara')).toBe(true);
        expect(yield* repo.hasOpenFor('b1', 'omar')).toBe(false);
      }),
    );
  });

  test('a change saves only what it names, and replaces labels only when given them', () => {
    run((repo) =>
      Effect.gen(function* body() {
        yield* repo.insert(row('i1', { labels: ['api'] }), ['l1']);
        yield* repo.save('i1', { title: 'New', priority: 2 });
        expect(yield* repo.byId('i1')).toMatchObject({ title: 'New', priority: 2, labels: ['api'] });
        yield* repo.save('i1', { labels: ['ui'] }, ['l2']);
        expect((yield* repo.byId('i1'))?.labels).toEqual(['ui']);
        yield* repo.save('i1', { assignee: { kind: 'person', email: SARA } });
        expect((yield* repo.byId('i1'))?.assignee).toEqual({ kind: 'person', email: SARA });
        yield* repo.save('i1', { assignee: null });
        expect((yield* repo.byId('i1'))?.assignee).toBeNull();
      }),
    );
  });

  test('live ones leave out the archived, and a status finds its own', () => {
    run((repo) =>
      Effect.gen(function* body() {
        yield* repo.insert(row('a', { number: 1, status: 's1' }), []);
        yield* repo.insert(row('b', { number: 2, status: 's2' }), []);
        yield* repo.insert(row('c', { number: 3, archived: true }), []);
        expect((yield* repo.live('b1')).map((i) => i.id).sort()).toEqual(['a', 'b']);
        const counted = (yield* repo.counted('b1')).sort((x, y) => x.id.localeCompare(y.id));
        expect(counted).toEqual([
          { id: 'a', board: 'b1', status: 's1', asks: false },
          { id: 'b', board: 'b1', status: 's2', asks: false },
        ]);
        expect((yield* repo.liveIn('b1', ['s2'])).map((i) => i.id)).toEqual(['b']);
        expect(yield* repo.ofBoard('b1')).toHaveLength(3);
        expect((yield* repo.archived('b1')).map((i) => i.id)).toEqual(['c']);
      }),
    );
  });

  test('an old key still leads to it', () => {
    run((repo) =>
      Effect.gen(function* body() {
        yield* repo.insert(row('a', { number: 4 }), []);
        yield* repo.keepKey('OLD-4', 'a');
        expect(yield* repo.redirect('OLD-4')).toBe('a');
        expect(yield* repo.redirect('OLD-5')).toBeUndefined();
        expect(yield* repo.hasKey('b1', 'ENG-9')).toBe(false);
        yield* repo.saveLink('a', { linearKey: 'ENG-9' });
        expect(yield* repo.hasKey('b1', 'ENG-9')).toBe(true);
      }),
    );
  });
});

describe('search', () => {
  test('finds by title, description or comment, from three letters, and shorter ones by a scan', () => {
    run((repo) =>
      Effect.gen(function* body() {
        yield* repo.insert(row('a', { number: 1, title: 'Fix OAuth login' }), []);
        yield* repo.insert(row('b', { number: 2, title: 'Other', body: 'the oauth callback' }), []);
        yield* repo.insert(row('c', { number: 3, title: 'Unrelated' }), []);
        expect((yield* repo.search('b1', 'OAUTH')).sort()).toEqual(['a', 'b']);
        expect((yield* repo.search('b1', 'Au')).sort()).toEqual(['a', 'b']);
        expect(yield* repo.search('b1', 'zzz')).toEqual([]);
        yield* repo.save('c', { title: 'now about oauth' });
        expect(yield* repo.search('b1', 'oauth')).toHaveLength(3);
      }),
    );
  });
});

describe('history', () => {
  test('appended, and read newest first up to a limit', () => {
    run((repo) =>
      Effect.gen(function* body() {
        yield* repo.insert(row('a'), []);
        for (let n = 1; n <= 3; n++) {
          yield* repo.addHistory({
            issue: 'a',
            at: n,
            kind: 'edit',
            by: 'person:sara@example.com',
            from: `${n}`,
            to: `${n + 1}`,
          });
        }
        const last = yield* repo.history('a', 2);
        expect(last.map((h) => h.at)).toEqual([3, 2]);
        expect(yield* repo.hasHistoryFrom('lin-9')).toBe(false);
        yield* repo.addHistory({
          issue: 'a',
          at: 9,
          kind: 'archived',
          by: 'person:sara@example.com',
          linearId: 'lin-9',
        });
        expect(yield* repo.hasHistoryFrom('lin-9')).toBe(true);
        expect(yield* repo.lastArchive('a')).toMatchObject({ at: 9 });
      }),
    );
  });
});

describe('relations and links', () => {
  test('a relation is found from either end, and dropped', () => {
    run((repo) =>
      Effect.gen(function* body() {
        yield* repo.insert(row('a', { number: 1 }), []);
        yield* repo.insert(row('b', { number: 2 }), []);
        yield* repo.addRelation({ id: 'r1', issue: 'a', type: 'blocks', to: 'b' });
        expect((yield* repo.relationsFrom('a')).map((r) => r.id)).toEqual(['r1']);
        expect((yield* repo.relationsTo('b')).map((r) => r.id)).toEqual(['r1']);
        expect((yield* repo.relationsAround('b')).map((r) => r.id)).toEqual(['r1']);
        expect((yield* repo.known('a', 'blocks', 'b'))?.id).toBe('r1');
        yield* repo.saveRelation('r1', { gone: true });
        expect((yield* repo.relation('r1'))?.gone).toBe(true);
        yield* repo.dropRelation('r1');
        expect(yield* repo.relation('r1')).toBeUndefined();
        yield* repo.addRelation({ id: 'r2', issue: 'a', type: 'duplicate', to: 'b' });
        yield* repo.dropRelations('b1');
        expect(yield* repo.relationsAround('a')).toEqual([]);
      }),
    );
  });

  test('a link entry is kept with the issue and dropped', () => {
    run((repo) =>
      Effect.gen(function* body() {
        yield* repo.insert(row('a'), []);
        yield* repo.addLinkEntry({
          id: 'k1',
          issue: 'a',
          url: 'https://example.com',
          by: 'person:sara@example.com',
          at: 1,
        });
        expect((yield* repo.linkEntries('a')).map((l) => l.url)).toEqual(['https://example.com']);
        expect((yield* repo.linksOf(['a'])).get('a')).toHaveLength(1);
        yield* repo.dropLinkEntry('k1');
        expect(yield* repo.linkEntries('a')).toEqual([]);
      }),
    );
  });
});

describe('followers', () => {
  test('a person follows, stops and is remembered as having stopped', () => {
    run((repo) =>
      Effect.gen(function* body() {
        yield* repo.insert(row('a'), []);
        expect(yield* repo.hasSubscription('a', SARA)).toBe(false);
        yield* repo.setSubscription('a', SARA, true);
        expect(yield* repo.subscribed('a', SARA)).toBe(true);
        yield* repo.setSubscription('a', SARA, false);
        expect(yield* repo.subscribed('a', SARA)).toBe(false);
        expect(yield* repo.hasSubscription('a', SARA)).toBe(true);
      }),
    );
  });
});

describe('the link to Linear', () => {
  test('a link saved in part, a revision that counts each change waiting to go, and the pushes remembered', () => {
    run((repo) =>
      Effect.gen(function* body() {
        yield* repo.insert(row('a'), []);
        expect(yield* repo.revisionOf('a')).toBe(0);
        yield* repo.saveLink('a', { linearId: 'lin-1', linearKey: 'LIN-1' });
        yield* repo.saveLink('a', { linearSync: { state: 'pending', note: '' } });
        expect(yield* repo.byId('a')).toMatchObject({
          linearId: 'lin-1',
          linearKey: 'LIN-1',
          linearSync: { state: 'pending', note: '' },
        });
        expect(yield* repo.revisionOf('a')).toBe(1);
        yield* repo.saveLink('a', { linearSync: { state: 'pending', note: '' } });
        expect(yield* repo.revisionOf('a')).toBe(2);
        yield* repo.recordPush('a', 'title', { value: 'T', pushedMs: 10, remoteUpdatedMs: 5 });
        expect(yield* repo.lastPush('a', 'title')).toEqual({ value: 'T', pushedMs: 10, remoteUpdatedMs: 5 });
        expect(yield* repo.lastPush('a', 'body')).toBeUndefined();
        expect(yield* repo.linkedIds('b1')).toEqual(['lin-1']);
        expect(yield* repo.unlinked('b1')).toEqual([]);
        expect((yield* repo.ofLinear('b1', 'lin-1'))?.id).toBe('a');
        yield* repo.saveLink('a', { linearId: '', linearKey: '', linearSync: { state: '', note: '' } });
        expect(yield* repo.linkedIds('b1')).toEqual([]);
        expect(yield* repo.unlinked('b1')).toEqual(['a']);
      }),
    );
  });
});
