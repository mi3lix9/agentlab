// The JSON of tasks, ledger items and thread lines as columns of their own: the field lists, the tables that hold them, and
// the one-time move of an existing companion.db (0002_columns, columns.ts): nothing lost, a copy kept, done once.
import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COLUMNS_STEP,
  COMPANION_MIGRATIONS,
  FOLD_STEP,
  ITEM_FIELDS,
  LINE_FIELDS,
  TASK_FIELDS,
  fromColumns,
  openCompanionDb,
  toColumns,
  type ColumnField,
} from '@agentlab/platform/companion';
import { eq, getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { schema } from '#backend/src/features/tasks/index.ts';
import { recordColumns, recordOf } from '#backend/src/features/tasks/utils/columns.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tasks-columns-'));
  dirs.push(dir);
  return dir;
}

const names = (fields: readonly ColumnField[]): string[] => fields.map((f) => f.col);
const columnsOf = (client: Database, table: string): string[] =>
  (client.query(`pragma table_info("${table}")`).all() as { name: string }[]).map((c) => c.name);

// A task's record as the companion kept it before: every kind of value a field holds, and what an old task lacks.
const RECORD = {
  thread: 'T3-1',
  title: 'Check the queue',
  route: { project: '/workspace', by: 'default', why: 'nothing named a project' },
  channel: 'C1',
  thread_ts: '1.1',
  outbox: 'o1',
  trigger_ts: '1.1',
  line: null,
  start: '2026-12-01T10:00:00.000Z',
  burst_start: '2026-12-01T10:00:00.000Z',
  seen: '2026-12-01T10:00:00.000Z',
  step_from: '2026-12-01T10:00:00.000Z',
  asked: ['U1'],
  prs: ['https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2'],
  workers_said: 2,
  last_status: '',
  last_status_at: 1_764_583_200_500,
  quiet_since: 0,
  options: { mode: 'x' },
  moved: false,
  party: { kind: 'colleague', user: 'U_ALEX' },
  turn: { n: 1, by: 'owner', state: 'ended', outcome: 'answered', at: 1500, ended: 2500 },
  source_thread: null,
  summary: { text: 'A summary', count: 3, at: 9000 },
  headline: 'The queue',
  source: 'slack',
  phase: 'paused',
  paused: { at: 11_500, resumes_at: 99_250, run: 'r1', why: 'limit', told: 12_500, checked: 13_500 },
  retry: { state: 'waiting', count: 2, at: 14_500 },
  ended: '2026-12-02T10:00:00.000Z',
  poll: 'p1',
};

// The same record as a companion.db of seconds kept it (0004_time_ms moves it to RECORD's ms).
const SECONDS_RECORD = {
  ...RECORD,
  last_status_at: 1_764_583_200.5,
  turn: { n: 1, by: 'owner', state: 'ended', outcome: 'answered', at: 1.5, ended: 2.5 },
  summary: { text: 'A summary', count: 3, at: 9 },
  paused: { at: 11.5, resumes_at: 99.25, run: 'r1', why: 'limit', told: 12.5, checked: 13.5 },
  retry: { state: 'waiting', count: 2, at: 14.5 },
};

// What one column each holds: the fields the card and the tasks' own columns carry are mapped by recordColumns.
const MAPPED = new Set([
  'thread',
  'route',
  'party',
  'summary',
  'prs',
  'source',
  'phase',
  'paused',
  'retry',
  'ended',
  'poll',
]);
const PLAIN = Object.fromEntries(Object.entries(RECORD).filter(([key]) => !MAPPED.has(key)));

const ITEM = {
  by: 'Alex',
  text: 'On it.',
  files: ['a.png'],
  private: false,
  msgs: [['C1', '1.1']],
  history: [['received', 1000, '']],
};

// A companion.db as 0001_v2 left it (the fold done), with these rows in the JSON columns the move empties.
function before(dir: string): string {
  const path = join(dir, 'companion.db');
  const client = new Database(path, { create: true });
  client.run('pragma foreign_keys = on');
  migrate(drizzle({ client }), COMPANION_MIGRATIONS.slice(0, 2));
  client.query('insert into meta (key, value, at) values (?, ?, ?)').run(FOLD_STEP, '{}', 1);
  const task = client.query(
    'insert into tasks (id, title, thread_id, created_ms, updated_ms, record) values (?, ?, ?, 1, 1, ?)',
  );
  task.run('C1:1.1', 'Check the queue', 'T3-1', JSON.stringify({ ...SECONDS_RECORD, nudged: 2, owner_stop: 5 }));
  task.run('C1:2.1', 'History only', '', null);
  client
    .query(
      "insert into ledger_items (id, task_id, seq, kind, state, at_ms, updated_ms, data) values ('C1:1.1#1', 'C1:1.1', 1, 'message', 'sent', 1000, 2000, ?)",
    )
    .run(JSON.stringify({ ...ITEM, history: [['received', 1, '']] })); // seconds, as it was kept
  client
    .query("insert into thread (id, task, at, data) values ('C1:1.1|1.1', 'C1:1.1', 1.5, ?)")
    .run(JSON.stringify({ ts: '1.1', who: 'Alex', kind: 'person', where: '#x', text: 'hi', files: [], state: 'said' }));
  client.close();
  return path;
}

describe('the field lists', () => {
  test('each table has exactly the columns of its list, the schema and the migration agree', () => {
    const dir = folder();
    const { client } = openCompanionDb(join(dir, 'companion.db'));
    try {
      for (const [name, table, fields] of [
        ['tasks', schema.tasks, TASK_FIELDS],
        ['ledger_items', schema.ledgerItems, ITEM_FIELDS],
        ['thread', schema.thread, LINE_FIELDS],
      ] as const) {
        const declared = Object.values<{ name: string }>(getTableColumns(table)).map((c) => c.name);
        expect(columnsOf(client, name).toSorted((a, b) => a.localeCompare(b))).toEqual(
          declared.toSorted((a, b) => a.localeCompare(b)),
        );
        for (const col of names(fields)) expect(declared).toContain(col);
      }
    } finally {
      client.close();
    }
  });

  test('a record reads back as it was written: absent fields stay absent, empty and false values stay', () => {
    const cols = toColumns(TASK_FIELDS, PLAIN);
    expect(cols['moved']).toBe(0);
    expect(cols['source_thread']).toBe('null');
    expect(cols['model']).toBeNull();
    expect(cols['title']).toBe('Check the queue');
    expect(fromColumns(TASK_FIELDS, cols)).toEqual(PLAIN);
  });

  test('a record is one column per fact: the party, summary, pause, retry, end and poll are columns, the pull requests rows', () => {
    const [cols, prs] = recordColumns(RECORD);
    expect(prs).toEqual(RECORD.prs);
    expect(cols).toMatchObject({
      threadId: 'T3-1',
      source: 'slack',
      phase: 'paused',
      project: '/workspace',
      routeBy: 'default',
      party: 'colleague',
      partyUser: 'U_ALEX',
      summary: 'A summary',
      summaryCount: 3,
      summaryMs: 9000,
      pausedMs: 11_500,
      resumesAtMs: 99_250,
      pausedRun: 'r1',
      pausedWhy: 'limit',
      pausedToldMs: 12_500,
      pausedCheckedMs: 13_500,
      retryState: 'waiting',
      retryCount: 2,
      retryMs: 14_500,
      endedMs: Date.parse('2026-12-02T10:00:00.000Z'),
      pollId: 'p1',
    });
    const dir = folder();
    const { client } = openCompanionDb(join(dir, 'companion.db'));
    try {
      const db = drizzle({ client });
      db.insert(schema.tasks)
        .values({ id: 'T1', createdMs: 1, updatedMs: 1, ...cols })
        .run();
      const row = db.select().from(schema.tasks).get();
      expect(row && recordOf(row, prs)).toEqual(RECORD);
      db.update(schema.tasks)
        .set({
          ...recordColumns({ ...RECORD, party: undefined, summary: undefined, paused: undefined, retry: undefined })[0],
        })
        .run();
      const bare = db.select().from(schema.tasks).get();
      expect(bare && recordOf(bare, [])).not.toHaveProperty('paused');
      expect(bare && recordOf(bare, [])).not.toHaveProperty('retry');
      expect(bare && recordOf(bare, [])).not.toHaveProperty('summary');
      expect(bare && recordOf(bare, [])).not.toHaveProperty('party');
    } finally {
      client.close();
    }
  });

  test('a value of the wrong kind is refused, not stored', () => {
    expect(() => toColumns(TASK_FIELDS, { ...RECORD, workers_said: '2' })).toThrow('workers_said');
    expect(() => toColumns(ITEM_FIELDS, { private: 'yes' })).toThrow('private');
  });
});

describe('0002_columns on an existing companion.db', () => {
  test('every task, ledger item and thread line moves with its fields; a copy is kept first', () => {
    const dir = folder();
    const path = before(dir);
    const { client } = openCompanionDb(path);
    try {
      expect(existsSync(join(dir, '.pre-ts', '0002_columns', 'companion.db'))).toBe(true);
      expect(columnsOf(client, 'tasks')).not.toContain('record');
      expect(columnsOf(client, 'ledger_items')).not.toContain('data');
      expect(columnsOf(client, 'thread')).not.toContain('data');
      const tasks = client.query('select * from tasks order by id').all() as Record<string, unknown>[];
      expect(tasks.map((t) => [t['id'], t['followed']])).toEqual([
        ['C1:1.1', 1],
        ['C1:2.1', 0],
      ]);
      const prs = client.query('select url from task_prs where task_id = ? order by position').all('C1:1.1') as {
        url: string;
      }[];
      const row = drizzle({ client }).select().from(schema.tasks).where(eq(schema.tasks.id, 'C1:1.1')).get();
      expect(
        row &&
          recordOf(
            row,
            prs.map((p) => p.url),
          ),
      ).toEqual(RECORD); // the retired nudged and owner_stop are gone
      expect(tasks[1]?.['channel']).toBeNull();
      const item = client.query('select * from ledger_items').get() as Record<string, unknown>;
      const { msgs, ...plain } = ITEM;
      expect(fromColumns(ITEM_FIELDS, item)).toEqual(plain);
      expect(client.query('select channel, ts from ledger_item_msgs order by position').all()).toEqual([
        { channel: msgs[0]?.[0], ts: msgs[0]?.[1] },
      ]);
      expect([item['kind'], item['state'], item['at_ms'], item['updated_ms']]).toEqual(['message', 'sent', 1000, 2000]);
      const line = client.query('select * from thread').get() as Record<string, unknown>;
      expect(fromColumns(LINE_FIELDS, line)).toEqual({
        ts: '1.1',
        who: 'Alex',
        kind: 'person',
        where: '#x',
        text: 'hi',
        files: [],
        state: 'said',
      });
      expect(
        JSON.parse(
          String((client.query('select value from meta where key = ?').get(COLUMNS_STEP) as { value: string }).value),
        ),
      ).toEqual({
        tasks: 1,
        items: 1,
        lines: 1,
      });
    } finally {
      client.close();
    }
  });

  test('it runs once: a second start changes nothing', () => {
    const dir = folder();
    const path = before(dir);
    openCompanionDb(path).client.close();
    const first = new Database(path, { readonly: true });
    const rows = first.query('select * from tasks order by id').all();
    first.close();
    const again = openCompanionDb(path);
    try {
      expect(again.client.query('select * from tasks order by id').all()).toEqual(rows);
      expect(again.client.query('select count(*) n from meta where key = ?').get(COLUMNS_STEP)).toEqual({ n: 1 });
    } finally {
      again.client.close();
    }
  });

  test('a field no column holds stops the move and leaves the database as it was', () => {
    const dir = folder();
    const path = before(dir);
    const raw = new Database(path);
    raw.query("update tasks set record = json_set(record, '$.surprise', 1) where id = 'C1:1.1'").run();
    raw.close();
    expect(() => openCompanionDb(path)).toThrow('surprise');
    const check = new Database(path, { readonly: true });
    try {
      expect(columnsOf(check, 'tasks')).toContain('record');
      expect(check.query('select count(*) n from meta where key = ?').get(COLUMNS_STEP)).toEqual({ n: 0 });
      expect(check.query('select count(*) n from tasks where followed = 1').get()).toEqual({ n: 0 });
    } finally {
      check.close();
    }
  });
});
