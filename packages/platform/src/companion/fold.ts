// The one-time move into companion.db v2, after its 0001_v2 migration renamed the old tables: each task's record (the
// store's task:<id> row) and its card (tasks_v1) become one tasks row, the record's ledger and review rows of their own
// (a task with no record keeps its published items), decisions get columns, settings.json's values become the
// settings table. Every other store row (the transports' tg:* and wa:* among them) stays as it is. One transaction:
// every count is read back before the old tables and rows are dropped, and a step that fails leaves them all as they were.
import type { Database } from 'bun:sqlite';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DECISION_KINDS, DECISION_STATES, PHASES, ROUTE_BY } from '@agentlab/core/companion-model';
import { isRecord } from '@agentlab/core/json';
import { asStringOrNull } from '../utils/json.ts';
import { ledgerRow, type LedgerRow } from './rows.ts';

export const FOLD_STEP = 'v2-fold';

const STATUSES = ['working', 'waiting', 'paused', 'done', 'failed', 'stopped'];
const OPEN = new Set(['working', 'waiting', 'paused']);
const KINDS = ['task', 'errand', 'review'];
const PARTIES = ['owner', 'colleague', 'errand'];

type Row = Record<string, unknown>;

export interface Folded {
  tasks: number;
  items: number;
  reviews: number;
  decisions: number;
  settings: number;
  dropped: number; // store rows that held task records
}

const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const oneOf = (v: unknown, allowed: readonly string[], fallback: string): string =>
  allowed.includes(text(v)) ? text(v) : fallback;

function has(client: Database, table: string): boolean {
  return client.query("select 1 from sqlite_master where type = 'table' and name = ?").get(table) !== null;
}

// An ISO stamp or epoch seconds (as a number or its text) in ms; null when it is neither.
function ms(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v * 1000);
  const t = text(v).trim();
  if (!t) return null;
  if (/^\d+(\.\d+)?$/.test(t)) return Math.round(Number(t) * 1000);
  const parsed = Date.parse(t);
  return Number.isFinite(parsed) ? parsed : null;
}

// A number of epoch seconds in ms (the v1 items' times); undefined for anything else.
const secondsMs = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) : undefined;

// '81/144' -> [81, 144]; [null, null] when it holds no such pair.
function pair(v: unknown): [number | null, number | null] {
  const m = /^(\d+)\/(\d+)$/.exec(text(v));
  return m ? [Number(m[1]), Number(m[2])] : [null, null];
}

// The task's row from its published card and its record: the record's own fields where the card has none (a task
// never published); the companion writes every card column again on its first publish.
function taskRow(id: string, card: Row | undefined, record: Row | undefined, now: number): Row {
  const c = card ?? {};
  const r = record ?? {};
  const route = isRecord(r['route']) ? r['route'] : {};
  const party = isRecord(r['party']) ? r['party']['kind'] : undefined;
  const [copiedN, copiedTotal] = pair(c['copied']);
  const [clearingN, clearingTotal] = pair(c['clearing']);
  let status = oneOf(c['status'], STATUSES, ms(c['ended'] ?? r['ended']) === null ? 'working' : 'done');
  let phase = oneOf(c['phase'] ?? r['phase'], PHASES, '');
  // a card left behind by a task that is gone (its start failed): never "working" again
  if (!record && OPEN.has(status)) [status, phase] = ['failed', 'failed'];
  return {
    id,
    kind: oneOf(c['kind'], KINDS, 'task'),
    title: text(c['title']) || text(r['headline']) || text(r['title']),
    requester: text(c['requester']),
    status,
    waiting: text(c['waiting']),
    outcome: text(c['outcome']),
    party: oneOf(c['party'] ?? party, PARTIES, 'owner'),
    phase,
    thread_id: text(c['thread']) || text(r['thread']),
    chat_link: text(c['slack']),
    source: text(c['source']) || text(r['source']),
    case_link: text(c['case_link']),
    project: text(c['project']) || text(route['project']),
    route_by: oneOf(c['route_by'] ?? route['by'], ROUTE_BY, ''),
    route_why: text(c['route_why']) || text(route['why']),
    started_by: text(c['started_by']),
    via: text(c['via']),
    approved_by: text(c['approved_by']),
    summary: text(c['summary']),
    copied_n: copiedN,
    copied_total: copiedTotal,
    clearing_n: clearingN,
    clearing_total: clearingTotal,
    resumes_at_ms: ms(c['resumes_at']),
    created_ms: ms(r['start']) ?? ms(c['started']) ?? 0,
    updated_ms: ms(c['updated']) ?? now,
    ended_ms: ms(r['ended'] ?? c['ended']),
    record: record ? JSON.stringify(Object.fromEntries(Object.entries(record).filter(([k]) => !PARTS.has(k)))) : null,
  };
}

// The task's review as its row (the reviews feature owns the table; this is the shape the fold wrote it in): each field
// the record has, the rest null.
function reviewOf(taskId: string, review: Row): Row {
  const str = asStringOrNull;
  const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);
  const blob = (v: unknown): string | null => (typeof v === 'object' && v !== null ? JSON.stringify(v) : null);
  return {
    task_id: taskId,
    review_id: str(review['id']),
    repo: str(review['repo']),
    number: int(review['number']),
    url: str(review['url']),
    head: str(review['head']),
    installation: int(review['installation']),
    rereview: str(review['rereview']),
    author: str(review['author']),
    title: str(review['title']),
    asked_by: Array.isArray(review['asked_by']) ? JSON.stringify(review['asked_by']) : null,
    published: str(review['published']),
    summary: str(review['summary']),
    plan: blob(review['plan']),
    counts: blob(review['counts']),
    detail: blob(review['detail']),
  };
}

// The record's fields that live in tables of their own.
const PARTS = new Set(['items', 'review']);

function insert(client: Database, table: string, row: Row): void {
  const cols = Object.keys(row);
  client
    .query(`insert into ${table} (${cols.map((c) => `"${c}"`).join(', ')}) values (${cols.map(() => '?').join(', ')})`)
    .run(...(cols.map((c) => row[c]) as never[]));
}

// The item in the ledger_items table as 0001_v2 made it: its fields but the row's own in one JSON column.
function insertItem(client: Database, row: LedgerRow): void {
  insert(client, 'ledger_items', {
    id: row.id,
    task_id: row.taskId,
    seq: row.seq,
    kind: row.kind,
    state: row.state,
    at_ms: row.atMs,
    updated_ms: row.updatedMs,
    data: JSON.stringify(row.data),
  });
}

function count(client: Database, table: string): number {
  return (client.query(`select count(*) as n from ${table}`).get() as { n: number }).n;
}

function settingsOf(dir: string): [Row, number] {
  const path = join(dir, 'settings.json');
  if (!existsSync(path)) return [{}, 0];
  try {
    const read = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return [isRecord(read) ? read : {}, Math.round(statSync(path).mtimeMs)];
  } catch {
    return [{}, 0];
  }
}

// Moves companion.db's v1 rows into v2 once (recorded in meta as FOLD_STEP); null when it was done before.
export function fold(client: Database, dir: string, now = Date.now()): Folded | null {
  if (client.query('select 1 from meta where key = ?').get(FOLD_STEP)) return null;
  const run = client.transaction((): Folded => {
    const records = new Map<string, Row>();
    for (const r of client.query("select key, value from store where key like 'task:%'").all() as Row[]) {
      const value = JSON.parse(text(r['value'])) as unknown;
      if (isRecord(value)) records.set(text(r['key']).slice('task:'.length), value);
    }
    const cards = new Map<string, Row>();
    if (has(client, 'tasks_v1'))
      for (const c of client.query('select * from tasks_v1').all() as Row[]) cards.set(text(c['id']), c);
    const published = new Map<string, Row[]>();
    if (has(client, 'items_v1'))
      for (const i of client.query('select * from items_v1 order by task, seq').all() as Row[])
        published.set(text(i['task']), [...(published.get(text(i['task'])) ?? []), i]);

    const ids = new Set([...cards.keys(), ...records.keys()]);
    let items = 0;
    let reviews = 0;
    for (const id of ids) {
      const record = records.get(id);
      insert(client, 'tasks', taskRow(id, cards.get(id), record, now));
      if (record) {
        for (const item of Array.isArray(record['items']) ? (record['items'] as unknown[]) : []) {
          const row = isRecord(item)
            ? ledgerRow(id, { ...item, at: secondsMs(item['at']), updated: secondsMs(item['updated']) }, now)
            : undefined;
          if (!row) continue;
          insertItem(client, row);
          items += 1;
        }
        if (isRecord(record['review'])) {
          insert(client, 'reviews', reviewOf(id, record['review']));
          reviews += 1;
        }
        continue;
      }
      for (const p of published.get(id) ?? []) {
        const data = JSON.parse(text(p['data'])) as unknown;
        const row = ledgerRow(id, { id: p['seq'], kind: p['kind'], state: p['state'], at: secondsMs(p['at']) }, now);
        if (!row) continue;
        const updatedMs = ms(p['updated']) ?? row.atMs;
        insertItem(client, { ...row, updatedMs, data: isRecord(data) ? data : {} });
        items += 1;
      }
    }

    let decisions = 0;
    if (has(client, 'decisions_v1')) {
      for (const d of client.query('select * from decisions_v1').all() as Row[]) {
        if (!DECISION_KINDS.includes(text(d['kind']) as never) || !DECISION_STATES.includes(text(d['state']) as never))
          continue;
        const data = JSON.parse(text(d['data'])) as unknown;
        const f = isRecord(data) ? data : {};
        insert(client, 'decisions', {
          id: d['id'],
          task_id: ids.has(text(f['task'])) ? text(f['task']) : null,
          kind: d['kind'],
          state: d['state'],
          at_ms: ms(d['at']) ?? now,
          title: text(f['title']),
          body: text(f['body']),
          who: text(f['who']),
          yes: text(f['yes']),
          no: text(f['no']),
          result: text(f['result']),
          change: f['change'] === true ? 1 : 0,
        });
        decisions += 1;
      }
    }

    const [values, at] = settingsOf(dir);
    for (const [key, value] of Object.entries(values))
      insert(client, 'settings', { key, value: JSON.stringify(value), version: 1, updated_ms: at || now, by: '' });

    const want: [string, number][] = [
      ['tasks', ids.size],
      ['ledger_items', items],
      ['reviews', reviews],
      ['decisions', decisions],
      ['settings', Object.keys(values).length],
    ];
    for (const [table, n] of want) {
      const got = count(client, table);
      if (got !== n) throw new Error(`companion.db v2: ${table} holds ${got} rows, ${n} were written`);
    }
    for (const old of ['tasks_v1', 'items_v1', 'decisions_v1']) client.run(`drop table if exists ${old}`);
    const dropped = client.run("delete from store where key like 'task:%'").changes;
    const folded = { tasks: ids.size, items, reviews, decisions, settings: Object.keys(values).length, dropped };
    client.query('insert into meta (key, value, at_ms) values (?, ?, ?)').run(FOLD_STEP, JSON.stringify(folded), now);
    return folded;
  });
  return run();
}
