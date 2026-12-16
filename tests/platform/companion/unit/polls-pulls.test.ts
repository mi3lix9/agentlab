// The polls' and the open pull requests' JSON as columns of their own: the field lists and the one-time move of an existing
// companion.db (0003_polls_pulls, columns.ts): nothing lost, a copy kept, done once.
import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import {
  COLUMNS_STEP,
  POLLS_PULLS_STEP,
  POLL_FIELDS,
  PULL_FIELDS,
  fromColumns,
  toColumns,
} from '#packages/platform/src/companion/columns.ts';
import { FOLD_STEP } from '#packages/platform/src/companion/fold.ts';
import { COMPANION_MIGRATIONS } from '#packages/platform/src/companion/migrations.ts';
import { openCompanionDb } from '#packages/platform/src/companion/store.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'companion-polls-pulls-'));
  dirs.push(dir);
  return dir;
}

const columnsOf = (client: Database, table: string): string[] =>
  (client.query(`pragma table_info("${table}")`).all() as { name: string }[]).map((c) => c.name);

const POLL = {
  closed: null,
  question: 'Lunch on Thursday?',
  channel: 'general',
  link: 'https://example.slack.com/archives/C1/p1',
  multiple: false,
  options: [{ label: 'Pizza', votes: 2, voters: [{ name: 'Sara', avatar: '' }] }],
};

const PULL = {
  title: 'Add the export button',
  url: 'https://github.com/example/app/pull/12',
  draft: false,
  author: 'example-admin',
  avatar: '',
  labels: [{ name: 'feature', color: '0e8a16' }],
  additions: 120,
  deletions: 8,
  created: '2026-12-01T10:00:00Z',
  head: 'abc1234',
  ci: 'passing',
  review: {
    status: 'done',
    outcome: '2 findings',
    counts: { findings: 2, blocking: 0, open: 2, open_blocking: 0, qa: '' },
  },
};

// What the columns hold; options and labels have tables of their own since 0005_tasks_columns.
const { options: _options, ...POLL_COLUMNS } = POLL;
const { labels: _labels, ...PULL_COLUMNS } = PULL;

// A companion.db as 0002_columns left it, with these rows in the JSON columns the move empties.
function before(dir: string): string {
  const path = join(dir, 'companion.db');
  const client = new Database(path, { create: true });
  client.run('pragma foreign_keys = on');
  migrate(drizzle({ client }), COMPANION_MIGRATIONS.slice(0, 3));
  const meta = client.query('insert into meta (key, value, at) values (?, ?, ?)');
  meta.run(FOLD_STEP, '{}', 1);
  meta.run(COLUMNS_STEP, '{}', 1);
  client
    .query("insert into polls (id, task, open, closes, data, updated) values ('p1', 't1', 1, 99.5, ?, 5.5)")
    .run(JSON.stringify(POLL));
  client
    .query("insert into pulls (id, repo, number, updated, data) values ('o/r#1', 'o/r', 1, '2026-12-02T10:00:00Z', ?)")
    .run(JSON.stringify(PULL));
  client.close();
  return path;
}

describe('the field lists', () => {
  test('a poll and a pull request read back as they were written, absent fields stay absent', () => {
    expect(fromColumns(POLL_FIELDS, toColumns(POLL_FIELDS, POLL))).toEqual(POLL_COLUMNS);
    expect(fromColumns(PULL_FIELDS, toColumns(PULL_FIELDS, PULL))).toEqual(PULL_COLUMNS);
    const { review: _review, ...open } = PULL_COLUMNS;
    expect(fromColumns(PULL_FIELDS, toColumns(PULL_FIELDS, open))).toEqual(open);
  });

  test('a poll that is open keeps its closed time as null, a closed one as the time', () => {
    expect(toColumns(POLL_FIELDS, POLL)['closed_ms']).toBeNull();
    expect(toColumns(POLL_FIELDS, { ...POLL, closed: 12_500 })['closed_ms']).toBe(12_500);
    expect(fromColumns(POLL_FIELDS, toColumns(POLL_FIELDS, { ...POLL, closed: 12_500 }))['closed']).toBe(12_500);
  });

  test('a value of the wrong kind is refused, not stored', () => {
    expect(() => toColumns(PULL_FIELDS, { ...PULL, additions: '120' })).toThrow('additions');
    expect(() => toColumns(POLL_FIELDS, { ...POLL, multiple: 'no' })).toThrow('multiple');
  });
});

describe('0003_polls_pulls on an existing companion.db', () => {
  test('every poll and pull request moves with its fields; a copy is kept first', () => {
    const dir = folder();
    const path = before(dir);
    const { client } = openCompanionDb(path);
    try {
      expect(existsSync(join(dir, '.pre-ts', '0003_polls_pulls', 'companion.db'))).toBe(true);
      expect(columnsOf(client, 'polls')).not.toContain('data');
      expect(columnsOf(client, 'pulls')).not.toContain('data');
      const poll = client.query('select * from polls').get() as Record<string, unknown>;
      expect([poll['id'], poll['task'], poll['open'], poll['closes_ms'], poll['updated_ms']]).toEqual([
        'p1',
        't1',
        1,
        99_500,
        5_500,
      ]);
      expect(fromColumns(POLL_FIELDS, poll)).toEqual(POLL_COLUMNS);
      expect(client.query('select position, label, votes from poll_options where poll_id = ?').all('p1')).toEqual([
        { position: 0, label: 'Pizza', votes: 2 },
      ]);
      expect(
        client.query('select option, position, name, avatar from poll_voters where poll_id = ?').all('p1'),
      ).toEqual([{ option: 0, position: 0, name: 'Sara', avatar: '' }]);
      const pull = client.query('select * from pulls').get() as Record<string, unknown>;
      expect([pull['id'], pull['repo'], pull['number'], pull['updated']]).toEqual([
        'o/r#1',
        'o/r',
        1,
        '2026-12-02T10:00:00Z',
      ]);
      expect(fromColumns(PULL_FIELDS, pull)).toEqual(PULL_COLUMNS);
      expect(client.query('select position, name, color from pull_labels where pull_id = ?').all('o/r#1')).toEqual([
        { position: 0, name: 'feature', color: '0e8a16' },
      ]);
      const step = client.query('select value from meta where key = ?').get(POLLS_PULLS_STEP) as { value: string };
      expect(JSON.parse(step.value)).toEqual({ polls: 1, pulls: 1 });
    } finally {
      client.close();
    }
  });

  test('it runs once: a second start changes nothing', () => {
    const dir = folder();
    const path = before(dir);
    openCompanionDb(path).client.close();
    const first = new Database(path, { readonly: true });
    const rows = [first.query('select * from polls').all(), first.query('select * from pulls').all()];
    first.close();
    const again = openCompanionDb(path);
    try {
      expect([
        again.client.query('select * from polls').all(),
        again.client.query('select * from pulls').all(),
      ]).toEqual(rows);
      expect(again.client.query('select count(*) n from meta where key = ?').get(POLLS_PULLS_STEP)).toEqual({ n: 1 });
    } finally {
      again.client.close();
    }
  });

  test('a field no column holds stops the move and leaves the database as it was', () => {
    const dir = folder();
    const path = before(dir);
    const raw = new Database(path);
    raw.query("update pulls set data = json_set(data, '$.surprise', 1)").run();
    raw.close();
    expect(() => openCompanionDb(path)).toThrow('surprise');
    const check = new Database(path, { readonly: true });
    try {
      expect(columnsOf(check, 'pulls')).toContain('data');
      expect(columnsOf(check, 'polls')).toContain('data');
      expect(check.query('select count(*) n from meta where key = ?').get(POLLS_PULLS_STEP)).toEqual({ n: 0 });
    } finally {
      check.close();
    }
  });

  test('a new database has the columns and no move to make', () => {
    const dir = folder();
    const { client } = openCompanionDb(join(dir, 'companion.db'));
    try {
      expect(columnsOf(client, 'polls').toSorted()).toEqual(
        ['id', 'task', 'open', 'closes_ms', 'updated_ms', ...POLL_FIELDS.map((f) => f.col)].toSorted(),
      );
      expect(columnsOf(client, 'pulls').toSorted()).toEqual(
        ['id', 'repo', 'number', 'updated', ...PULL_FIELDS.map((f) => f.col)].toSorted(),
      );
    } finally {
      client.close();
    }
  });
});
