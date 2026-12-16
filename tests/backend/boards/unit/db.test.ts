// docket.db: created 0600 with its folder 0700, migrated at start, opened again without change, and copied aside before
// a migration runs on a database that already exists.
import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '#tests/backend/support/docket/database.ts';
import { DEFAULT_PIPELINE, BoardsRepository, boards, labels } from '#backend/src/features/boards/index.ts';
import { comments } from '#backend/src/features/comments/index.ts';
import { notices } from '#backend/src/features/inbox/index.ts';
import {
  IssuesRepository,
  cycles,
  history,
  issueLabels,
  issueLinear,
  linearPushes,
  milestones,
} from '#backend/src/features/issues/index.ts';
import { runView } from '#backend/src/features/runs/index.ts';
import { Database, MIGRATIONS, orphans, type Db } from '#backend/src/core/database.ts';
import { oldBoard } from '#tests/backend/support/docket/helpers.ts';

// The boards and issues as the features' repositories read them from `db`.
const boardsWhere = (db: Db) =>
  Effect.runSync(
    Effect.flatMap(Effect.service(BoardsRepository), (repo) => repo.all()).pipe(
      Effect.provide(BoardsRepository.layer),
      Effect.provideService(Database, db),
    ),
  );
const issueById = (db: Db, id: string) =>
  Effect.runSync(
    Effect.flatMap(Effect.service(IssuesRepository), (repo) => repo.byId(id)).pipe(
      Effect.provide(IssuesRepository.layer),
      Effect.provideService(Database, db),
    ),
  );

describe('the database', () => {
  test('a new one is made private and migrated; opening it again changes nothing and copies nothing', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'docket-db-')), 'docket');
    const path = join(dir, 'docket.db');
    const db = openDb(path, 1);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(db.select().from(boards).all()).toEqual([]);
    db.$client.close();
    openDb(path, 2).$client.close();
    expect(existsSync(join(dir, 'backups'))).toBe(false);
  });

  test('an existing database with a migration pending is copied aside (0600) first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-db-'));
    const path = join(dir, 'docket.db');
    writeFileSync(path, ''); // an empty file is an empty SQLite database, with every migration still to run
    const db = openDb(path, 7);
    expect(db.select().from(boards).all()).toEqual([]);
    db.$client.close();
    expect(readdirSync(join(dir, 'backups'))).toEqual(['docket-7.db']);
    expect(statSync(join(dir, 'backups', 'docket-7.db')).mode & 0o777).toBe(0o600);
  });

  test('one made by the first migration gains the later ones with its rows kept, copied aside first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-db-'));
    const first = join(dir, 'first');
    const [init] = readdirSync(MIGRATIONS.docket).sort();
    cpSync(join(MIGRATIONS.docket, init ?? ''), join(first, init ?? ''), { recursive: true });
    const path = join(dir, 'docket.db');
    const old = openDb(path, 1, first);
    old.$client.run(
      `insert into comments (id, issue, parent, body, author, created, edited, deleted, mentions, linearId)
       values ('c1', 'i1', '', 'kept', '{"kind":"person","email":"sara@example.com"}', 5, 0, 0, '[]', 'lc-1')`,
    );
    old.$client.close();
    const db = openDb(path, 2);
    expect(db.select().from(comments).all()).toMatchObject([
      { id: 'c1', body: 'kept', linearId: 'lc-1', linearPending: '', shared: false },
    ]);
    db.$client.close();
    expect(readdirSync(join(dir, 'backups'))).toEqual(['docket-2.db']);
  });

  test('a board still at the old default of one run at once moves to three; one set otherwise keeps its number', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-db-'));
    const before = join(dir, 'before');
    const all = readdirSync(MIGRATIONS.docket).sort();
    for (const m of all.slice(0, all.indexOf('20261206143514_wip_three'))) {
      cpSync(join(MIGRATIONS.docket, m), join(before, m), { recursive: true });
    }
    const path = join(dir, 'docket.db');
    const old = openDb(path, 1, before);
    const pipeline = { ...DEFAULT_PIPELINE, repo: 'acme/app' };
    for (const [id, wip] of [
      ['one', 1],
      ['two', 2],
      ['five', 5],
    ] as const) {
      oldBoard(old, { id, key: id.toUpperCase(), pipeline: { ...pipeline, wip } });
    }
    old.$client.close();
    const db = openDb(path, 2);
    const rows = boardsWhere(db);
    expect(Object.fromEntries(rows.map((b) => [b.id, b.pipeline.wip]))).toEqual({ one: 3, two: 2, five: 5 });
    expect(rows.find((b) => b.id === 'one')?.pipeline).toEqual({ ...pipeline, wip: 3 });
    db.$client.close();
  });

  test('halts saved with their agent’s seconds are in ms, and a stopped run’s chats read halted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-db-'));
    try {
      const before = join(dir, 'before');
      const all = readdirSync(MIGRATIONS.docket).sort();
      for (const m of all.slice(0, all.indexOf('20261207154128_run_halt_repair'))) {
        cpSync(join(MIGRATIONS.docket, m), join(before, m), { recursive: true });
      }
      const path = join(dir, 'docket.db');
      const old = openDb(path, 1, before);
      const insert = (id: string, stage: string, halt: string | null) =>
        old.$client.run(
          `insert into runs (id, issue, agent, attempt, stage, by, started, updated, halt)
           values (?, 'i1', 'sara', 1, ?, 'x', 1, 1, ?)`,
          [id, stage, halt],
        );
      const halt = (state: string, at: number) => JSON.stringify({ state, why: 'w', at });
      insert('stopped-here', 'stopped', halt('requesting', 1_796_657_475_571));
      insert('failed-seconds', 'failed', halt('halted', 1_796_657_425.898));
      insert('stopped-seconds', 'stopped', halt('confirming', 1_796_657_430));
      insert('stopping', 'stopping', halt('requesting', 1_796_657_475_571));
      insert('no-halt', 'stopped', null);
      old.$client.close();
      const db = openDb(path, 2);
      const halts = Object.fromEntries(
        db
          .select()
          .from(runView)
          .all()
          .map((r) => [r.id, [r.stage, r.haltState ? { state: r.haltState, why: r.haltWhy, at: r.haltMs } : null]]),
      );
      expect(halts).toEqual({
        'stopped-here': ['stopped', { state: 'halted', why: 'w', at: 1_796_657_475_571 }],
        'failed-seconds': ['failed', { state: 'halted', why: 'w', at: 1_796_657_425_898 }],
        'stopped-seconds': ['stopped', { state: 'halted', why: 'w', at: 1_796_657_430_000 }],
        stopping: ['stopping', { state: 'requesting', why: 'w', at: 1_796_657_475_571 }],
        'no-halt': ['stopped', null],
      });
      db.$client.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('runs become run_view with their facts in columns, a stop under way stays a request, and a second open changes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-db-'));
    try {
      const before = join(dir, 'before');
      const all = readdirSync(MIGRATIONS.docket).sort();
      for (const m of all.slice(0, all.indexOf('20261209100000_run_requests'))) {
        cpSync(join(MIGRATIONS.docket, m), join(before, m), { recursive: true });
      }
      const path = join(dir, 'docket.db');
      const old = openDb(path, 1, before);
      const insert = (id: string, stage: string, extra: Record<string, string>) =>
        old.$client.run(
          `insert into runs (id, issue, agent, attempt, stage, by, started, updated, pr, ask, halt, resumable)
           values (?, 'i1', 'sara', 1, ?, 'x', 1, 2, ?, ?, ?, ?)`,
          [id, stage, extra.pr ?? null, extra.ask ?? null, extra.halt ?? null, extra.resumable ?? ''],
        );
      const pr = JSON.stringify({ repo: 'acme/app', number: 7, url: 'https://github.com/acme/app/pull/7' });
      const ask = JSON.stringify({ kind: 'merge', text: 'Merge?', at: 5 });
      insert('with-pr', 'merge_ok', { pr, ask });
      insert('over', 'failed', { resumable: 'approved' });
      const halt = (why: string) => JSON.stringify({ state: 'stuck', why, at: 3 });
      insert('stuck-stop', 'stopping', { halt: halt('the stop did not reach sara: down') });
      insert('plain-stop', 'stopping', { halt: JSON.stringify({ state: 'halting', why: '', at: 3 }) });
      old.$client.close();
      for (let open = 0; open < 2; open++) {
        const db = openDb(path, 2);
        const runs = Object.fromEntries(
          db
            .select()
            .from(runView)
            .all()
            .map((r) => [r.id, r]),
        );
        expect(runs['with-pr']).toMatchObject({ prNumber: 7, prRepo: 'acme/app', askKind: 'merge', askText: 'Merge?' });
        expect(runs.over).toMatchObject({ stage: 'failed', resumeTo: 'work' });
        expect(runs['plain-stop']).toMatchObject({ stage: 'stopping', haltState: 'requesting' });
        const requests = db.$client.query('select run_id, kind, state, why from run_requests order by run_id').all();
        expect(requests).toEqual([
          { run_id: 'plain-stop', kind: 'stop', state: 'sent', why: '' },
          { run_id: 'stuck-stop', kind: 'stop', state: 'refused', why: 'the stop did not reach sara: down' },
        ]);
        db.$client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a run saved stopped before stopping is stopping while its chats were not seen settled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-db-'));
    const before = join(dir, 'before');
    const all = readdirSync(MIGRATIONS.docket).sort();
    for (const m of all.slice(0, all.indexOf('20261205002412_run_stopping'))) {
      cpSync(join(MIGRATIONS.docket, m), join(before, m), { recursive: true });
    }
    const path = join(dir, 'docket.db');
    const old = openDb(path, 1, before);
    // in the columns runs had then: today's schema has more
    const insert = (id: string, halt: string | null) =>
      old.$client.run(
        `insert into runs (id, issue, agent, attempt, stage, by, started, updated, halt)
         values (?, 'i1', 'sara', 1, 'stopped', 'x', 1, 1, ?)`,
        [id, halt],
      );
    for (const state of ['requesting', 'confirming', 'stuck', 'halted'] as const) {
      insert(state, JSON.stringify({ state, why: '', at: 1 }));
    }
    insert('before-halts', null);
    old.$client.close();
    const db = openDb(path, 2);
    const stages = Object.fromEntries(
      db
        .select()
        .from(runView)
        .all()
        .map((r) => [r.id, r.stage]),
    );
    expect(stages).toEqual({
      requesting: 'stopping',
      confirming: 'stopping',
      stuck: 'stopping',
      halted: 'stopped',
      'before-halts': 'stopped',
    });
    db.$client.close();
  });

  test('a notice keeps its issue alone and an invitation its board; one whose issue or board is gone goes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-db-'));
    try {
      const before = join(dir, 'before');
      const all = readdirSync(MIGRATIONS.docket).sort();
      for (const m of all.slice(0, all.indexOf('20261208025244_notices_by_issue'))) {
        cpSync(join(MIGRATIONS.docket, m), join(before, m), { recursive: true });
      }
      const path = join(dir, 'docket.db');
      const old = openDb(path, 1, before);
      oldBoard(old, { id: 'b1', key: 'ENG' });
      oldBoard(old, { id: 'b2', key: 'OPS' });
      // the issue moved from b1 to b2 after its notice was made
      old.$client.run(
        `insert into issues (id, board, number, title, status, position, labels, creator, created, updated, entered,
           linearSync)
         values ('i1', 'b2', 1, 'Moved', 's1', 1, '[]', '{"kind":"person","email":"sara@example.com"}', 1, 1, 1,
           '{"state":"off","note":""}')`,
      );
      const notice = (id: number, board: string, issue: string) =>
        old.$client.run(
          `insert into notices (id, person, board, issue, kind, by, at) values (?, 'omar@example.com', ?, ?, 'mention',
             'person:sara@example.com', 1)`,
          [id, board, issue],
        );
      notice(1, 'b1', 'i1');
      notice(2, 'b2', '');
      notice(3, 'b1', 'gone');
      notice(4, 'gone', '');
      old.$client.close();
      const db = openDb(path, 2);
      expect(db.select().from(notices).all()).toMatchObject([
        { id: 1, board: null, issue: 'i1' },
        { id: 2, board: 'b2', issue: null },
      ]);
      db.$client.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('issues’ JSON becomes columns and rows of their own, every move gets its cause, and a second open changes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-db-'));
    try {
      const before = join(dir, 'before');
      const all = readdirSync(MIGRATIONS.docket).sort();
      for (const m of all.slice(0, all.indexOf('20261208120933_issue_columns'))) {
        cpSync(join(MIGRATIONS.docket, m), join(before, m), { recursive: true });
      }
      const path = join(dir, 'docket.db');
      const old = openDb(path, 1, before);
      oldBoard(old, { id: 'b1', key: 'ENG', pipeline: { ...DEFAULT_PIPELINE, repo: 'acme/app', wip: 2 } });
      const run = (sql: string, ...values: (string | number)[]) => old.$client.run(sql, values);
      run(
        `insert into statuses (id, board, name, type, color, position) values ('s1', 'b1', 'Todo', 'unstarted', '#000', 1)`,
      );
      run(`insert into labels (board, name, color) values ('b1', 'Bug', '#f00'), ('b1', 'bug', '#0f0')`);
      run(`insert into projects (id, board, name) values ('p1', 'b1', 'Auth')`);
      const issue = (id: string, number: number, fields: Record<string, string>) =>
        run(
          `insert into issues (id, board, number, title, status, position, labels, creator, created, updated, entered,
             linearSync, project, due, parent, assignee, start, cycle, milestone)
           values (?, 'b1', ?, ?, 's1', 1, ?, '{"kind":"person","email":"sara@example.com"}', 1, 1, 1,
             '{"state":"off","note":""}', ?, ?, ?, ?, ?, ?, ?)`,
          id,
          number,
          `Issue ${id}`,
          fields['labels'] ?? '[]',
          fields['project'] ?? '',
          fields['due'] ?? '',
          fields['parent'] ?? '',
          fields['assignee'] ?? 'null',
          fields['start'] ?? 'null',
          fields['cycle'] ?? 'null',
          fields['milestone'] ?? 'null',
        );
      const cycle = {
        id: 'c12',
        number: 12,
        name: 'Sprint',
        starts: '2026-05-25T00:00:00.000Z',
        ends: '2026-06-07T00:00:00.000Z',
      };
      const start = { state: 'ask', by: 'pipeline', at: 5, why: 'w', about: { reason: 'readied', who: 'sara' } };
      issue('i1', 1, {
        labels: '["Bug","Frontend"]',
        project: 'p1',
        due: '2026-12-24',
        assignee: '{"kind":"agent","agent":"omar","companion":"leafy"}',
        start: JSON.stringify(start),
        cycle: JSON.stringify(cycle),
        milestone: '{"id":"m1","name":"Beta"}',
      });
      issue('i2', 2, {
        parent: 'i1',
        project: 'gone',
        assignee: '{"kind":"person","email":"omar@example.com"}',
        cycle: JSON.stringify(cycle),
      });
      run(
        `insert into comments (id, issue, body, author, created, mentions)
         values ('c1', 'i1', 'Which provider sends the magic link?', '{"kind":"person","email":"sara@example.com"}', 2, '[]')`,
      );
      const moved = (by: string, detail: string) =>
        run(`insert into history (issue, at, kind, by, detail) values ('i1', 1, 'moved', ?, ?)`, by, detail);
      moved('linear', '');
      moved('person:sara@example.com', '');
      moved('agent:omar', '');
      moved('pipeline', '');
      moved('person:sara@example.com', 'its status was removed');
      run(`insert into history (issue, at, kind, by) values ('i1', 1, 'commented', 'person:sara@example.com')`);
      old.$client.close();

      const check = (db: ReturnType<typeof openDb>) => {
        expect(boardsWhere(db)[0]?.pipeline).toEqual({ ...DEFAULT_PIPELINE, repo: 'acme/app', wip: 2 });
        expect(issueById(db, 'i1')).toMatchObject({
          project: 'p1',
          due: '2026-12-24',
          parent: '',
          assignee: { kind: 'agent', agent: 'omar', companion: 'leafy' },
          start,
          cycle,
          milestone: { id: 'm1', name: 'Beta' },
        });
        expect(issueById(db, 'i1')?.labels.map((l) => l.toLowerCase())).toEqual(['bug', 'frontend']);
        expect(issueById(db, 'i2')).toMatchObject({
          project: '', // its project was gone
          parent: 'i1',
          assignee: { kind: 'person', email: 'omar@example.com' },
          start: null,
          labels: [],
          cycle,
          milestone: null,
        });
        expect(db.select().from(labels).all()).toHaveLength(2);
        expect(db.select().from(issueLabels).all()).toHaveLength(2);
        expect(db.select().from(cycles).all()).toHaveLength(1);
        expect(db.select().from(milestones).all()).toHaveLength(1);
        expect(
          db
            .select()
            .from(history)
            .all()
            .map((h) => h.cause),
        ).toEqual(['linear', 'person', 'agent', 'run', 'board', '']);
        const found = db.$client
          .query(`select rowid from issue_search where issue_search match '"magic link"'`)
          .all() as { rowid: number }[];
        expect(found).toHaveLength(1);
        expect(orphans(db)).toEqual([]);
      };
      const db = openDb(path, 2);
      check(db);
      db.$client.close();
      const again = openDb(path, 3);
      check(again);
      again.$client.close();
      expect(readdirSync(join(dir, 'backups'))).toEqual(['docket-2.db']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Linear’s settings, links and sync states become tables of their own with nothing lost, and a second open changes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-db-'));
    try {
      const before = join(dir, 'before');
      const all = readdirSync(MIGRATIONS.docket).sort();
      for (const m of all.slice(0, all.indexOf('20261209090000_linear_tables'))) {
        cpSync(join(MIGRATIONS.docket, m), join(before, m), { recursive: true });
      }
      const path = join(dir, 'docket.db');
      const old = openDb(path, 1, before);
      const run = (sql: string, ...values: (string | number)[]) => old.$client.run(sql, values);
      const settings = {
        on: true,
        team: 'team-1',
        label: 'agent',
        comments: false,
        state: 'ok' as const,
        note: '',
        at: 1_700_000_000_000,
        cursor: '2026-12-08T10:00:00.000Z',
        teams: [{ id: 'team-1', key: 'LIN', name: 'Linear team' }],
        by: 'sara@example.com',
        me: { id: 'u-me', name: 'Sara', email: 'sara@work.example', avatar: '' },
        repair: { state: 'running', done: 3, total: 9, changed: 1, at: 7, note: '' },
        repaired: 3,
      };
      const board = (id: string, key: string, linear: object) =>
        run(
          `insert into boards (id, kind, key, name, owner, linear, archived, created)
           values (?, 'team', ?, 'B', 'sara@example.com', ?, 0, 1)`,
          id,
          key,
          JSON.stringify(linear),
        );
      board('b1', 'ENG', settings);
      board('b2', 'OPS', { ...settings, on: false, state: 'off', cursor: '', teams: [], me: null, repair: undefined });
      run(
        `insert into statuses (id, board, name, type, color, position) values ('s1', 'b1', 'Todo', 'unstarted', '#000', 1)`,
      );
      const issue = (id: string, number: number, linear: Record<string, string>) =>
        run(
          `insert into issues (id, board, number, title, status, position, creator, created, updated, entered,
             linearId, linearKey, linearUrl, linearSeen, linearSync, linearAssignee, linearParent)
           values (?, 'b1', ?, ?, 's1', 1, '{"kind":"person","email":"sara@example.com"}', 1, 1, 1,
             ?, ?, ?, ?, ?, ?, ?)`,
          id,
          number,
          `Issue ${id}`,
          linear['id'] ?? '',
          linear['key'] ?? '',
          linear['url'] ?? '',
          linear['seen'] ?? '',
          linear['sync'] ?? '{"state":"","note":""}',
          linear['assignee'] ?? 'null',
          linear['parent'] ?? 'null',
        );
      issue('i1', 1, {
        id: 'lin-1',
        key: 'LIN-1',
        url: 'https://linear.app/x/issue/LIN-1',
        seen: '2026-12-08T10:00:00.000Z',
        sync: '{"state":"ok","note":""}',
        assignee: '{"id":"u-j","name":"Jordan","email":"j@x","avatar":""}',
        parent:
          '{"id":"lin-0","identifier":"LIN-0","title":"Epic","url":"https://linear.app/x/issue/LIN-0","state":"Started","type":"started"}',
      });
      issue('i2', 2, { sync: '{"state":"pending","note":"sending"}' }); // a push in flight when it stopped
      issue('i3', 3, { sync: '{"state":"error","note":"Rate limited"}', id: 'lin-3', key: 'LIN-3' });
      issue('i4', 4, {}); // never touched Linear
      old.$client.close();

      const check = (db: ReturnType<typeof openDb>) => {
        const [eng, ops] = boardsWhere(db);
        expect(eng?.linear).toEqual({
          ...settings,
          cursor: Date.parse('2026-12-08T10:00:00.000Z'),
          repair: { state: 'running', done: 3, total: 9, changed: 1, at: 7, note: '' },
        });
        expect(ops?.linear).toMatchObject({ on: false, state: 'off', cursor: 0, teams: [] });
        expect(issueById(db, 'i1')).toMatchObject({
          linearId: 'lin-1',
          linearKey: 'LIN-1',
          linearUrl: 'https://linear.app/x/issue/LIN-1',
          linearSeen: Date.parse('2026-12-08T10:00:00.000Z'),
          linearSync: { state: 'ok', note: '' },
          linearAssignee: { id: 'u-j', name: 'Jordan', email: 'j@x', avatar: '' },
          linearParent: { id: 'lin-0', identifier: 'LIN-0', title: 'Epic', type: 'started' },
        });
        expect(issueById(db, 'i2')?.linearSync).toEqual({ state: 'pending', note: '' });
        expect(issueById(db, 'i3')).toMatchObject({
          linearId: 'lin-3',
          linearSync: { state: 'error', note: 'Rate limited' },
        });
        expect(issueById(db, 'i4')?.linearSync.state).toBe('');
        expect(db.select().from(issueLinear).all()).toHaveLength(3);
        expect(db.select().from(linearPushes).all()).toEqual([]);
        expect(orphans(db)).toEqual([]);
      };
      const db = openDb(path, 2);
      check(db);
      db.$client.close();
      const again = openDb(path, 3);
      check(again);
      again.$client.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
