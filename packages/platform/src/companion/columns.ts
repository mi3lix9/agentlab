// The JSON the companion kept in companion.db (a task's record, a ledger item's data, a thread line's data, a poll's and an
// open pull request's data) as columns of their own, and the one-time steps that move the rows over (recorded in meta as
// COLUMNS_STEP and POLLS_PULLS_STEP). A field the row has no value for is NULL; a nested value is JSON text in its column.
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { stableJson } from '../utils/json.ts';
import { PullReview } from './tables.ts';
import {
  Any,
  Attachment,
  Audit,
  Card,
  Case,
  ItemHistory,
  Line,
  LineFiles,
  Mirror,
  Nudge,
  Phases,
  Post,
  Queued,
  RawTo,
  Turn,
} from './shapes.ts';

export const COLUMNS_STEP = 'v3-columns';
export const POLLS_PULLS_STEP = 'v4-polls-pulls';

// ms: a time the record counts in epoch ms, kept as it is in its column. seconds: one the old one-time steps found in a
// record of seconds, kept as integer ms (the steps' lists below; the lists the code reads and writes by are ms).
export type ColumnKind = 'text' | 'real' | 'seconds' | 'ms' | 'int' | 'bool' | 'json';
export interface ColumnField {
  key: string; // the field's name in the record
  col: string; // its column
  kind: ColumnKind;
  nullable?: boolean; // the record holds null for it (NULL in its column), not only no value
  schema?: z.ZodType; // a json field's shape: checked on write, parsed on read (the one-time moves leave it out)
}
export type Cell = string | number | null;
type Row = Record<string, unknown>;

const f = (key: string, kind: ColumnKind, col = key): ColumnField => ({ key, col, kind });

// A task's record but its ledger (ledger_items) and review (reviews). Names the card columns use too get an own_ prefix.
const V3_TASK_FIELDS: ColumnField[] = [
  f('thread', 'text', 'own_thread'),
  f('title', 'text', 'own_title'),
  f('route', 'json'),
  f('channel', 'text'),
  f('thread_ts', 'text'),
  f('outbox', 'text'),
  f('trigger_ts', 'text'),
  f('line', 'json'),
  f('start', 'text'),
  f('burst_start', 'text'),
  f('seen', 'text'),
  f('step_from', 'text'),
  f('asked', 'json'),
  f('prs', 'json'),
  f('workers_said', 'int'),
  f('last_status', 'text'),
  f('last_status_at', 'seconds', 'last_status_ms'),
  f('quiet_since', 'seconds', 'quiet_since_ms'),
  f('options', 'json'),
  f('key', 'text', 'own_key'),
  f('moved', 'bool'),
  f('audit', 'json'),
  f('party', 'json', 'own_party'),
  f('case', 'json'),
  f('turn', 'json'),
  f('phase', 'text', 'own_phase'),
  f('phases', 'json'),
  f('items_rev', 'int'),
  f('question', 'bool'),
  f('paused', 'json'),
  f('retry', 'json'),
  f('preview', 'bool'),
  f('seen_ts', 'text'),
  f('latest', 'text'),
  f('ended', 'text'),
  f('closed', 'text'),
  f('poll', 'text'),
  f('queue', 'json'),
  f('down_since', 'seconds', 'down_since_ms'),
  f('source', 'text', 'own_source'),
  f('source_ch', 'text'),
  f('source_im', 'bool'),
  f('source_thread', 'json'),
  f('mirror', 'json'),
  f('owner_dm', 'text'),
  f('summary', 'json', 'own_summary'),
  f('headline', 'text'),
  f('model', 'text'),
  f('escalated', 'text'),
  f('stop_cause', 'text'),
  f('pause_closed', 'text'),
];

// The record's fields a newer companion no longer keeps: left behind by the move, as the loader drops them.
// owner_stop (a time) is stop_cause 'agentlab' now.
export const RETIRED_TASK_FIELDS = ['nudged', 'told_t3', 'owner_stop'];

// A ledger item's fields but its id, kind, state and times (the row's other columns).
const V3_ITEM_FIELDS: ColumnField[] = [
  f('by', 'text'),
  f('to', 'text'),
  f('label', 'text'),
  f('text', 'text'),
  f('files', 'json'),
  f('private', 'bool'),
  f('first', 'bool'),
  f('ts', 'text'),
  f('card', 'json'),
  f('ref', 'text'),
  f('side', 'bool'),
  f('attachments', 'json'),
  f('after', 'text'),
  f('action', 'text'),
  f('md', 'text'),
  f('post', 'json'),
  f('where', 'text'),
  f('msgs', 'json'),
  f('reply', 'text'),
  f('details', 'text'),
  f('question', 'bool'),
  f('poll', 'json'),
  f('raw_to', 'json'),
  f('change', 'json'),
  f('note', 'text'),
  f('history', 'json'),
];

// A message of a case's thread as the chat app has it, but its id, task and time.
export const LINE_FIELDS: ColumnField[] = typed(
  [
    f('ts', 'text'),
    f('who', 'text'),
    f('kind', 'text'),
    f('avatar', 'text'),
    f('app', 'text'),
    f('where', 'text'),
    f('text', 'text'),
    f('files', 'json'),
    f('state', 'text'),
    f('link', 'text'),
    f('side', 'text'),
    f('markup', 'text'),
  ],
  { files: LineFiles },
);

// A poll but its id, task, open and closes (the row's other columns): when it closed, what it asks, where it was posted.
const V4_POLL_FIELDS: ColumnField[] = [
  { key: 'closed', col: 'closed_ms', kind: 'seconds', nullable: true },
  f('question', 'text'),
  f('channel', 'text'),
  f('link', 'text'),
  f('multiple', 'bool'),
  f('options', 'json'),
];

// An open pull request but its id, repo, number and updated (the row's other columns), with its latest review.
const V4_PULL_FIELDS: ColumnField[] = [
  f('title', 'text'),
  f('url', 'text'),
  f('draft', 'bool'),
  f('author', 'text'),
  f('avatar', 'text'),
  f('labels', 'json'),
  f('additions', 'int'),
  f('deletions', 'int'),
  f('created', 'text'),
  f('head', 'text'),
  f('ci', 'text'),
  f('review', 'json'),
];

// The fields below are what the columns of the rows hold now (the V3 and V4 lists are what the one-time steps moved).
const without = (fields: readonly ColumnField[], keys: readonly string[]): ColumnField[] =>
  fields.filter((x) => !keys.includes(x.key));

// The records count in ms now: a field the steps read as seconds is ms.
const inMs = (fields: readonly ColumnField[]): ColumnField[] =>
  fields.map((x) => (x.kind === 'seconds' ? { ...x, kind: 'ms' } : x));

// The fields with each json one's schema; a json field with none is a mistake.
function typed(fields: readonly ColumnField[], schemas: Record<string, z.ZodType>): ColumnField[] {
  return fields.map((x) => {
    if (x.kind !== 'json') return x;
    const schema = schemas[x.key];
    if (!schema) throw new Error(`companion.db: json field "${x.key}" has no schema`);
    return { ...x, schema };
  });
}

// A task's record fields that are one column each. The rest (thread, route, party, phase, source, summary, paused, retry,
// ended, poll, prs) share the card's columns or have columns and rows of their own: the tasks feature maps them.
export const TASK_FIELDS: ColumnField[] = inMs(
  typed(
    without(V3_TASK_FIELDS, [
      'thread',
      'route',
      'party',
      'phase',
      'source',
      'summary',
      'paused',
      'retry',
      'ended',
      'poll',
      'prs',
      'title',
      'key',
    ]).concat([f('title', 'text'), f('key', 'text'), f('sending_rules', 'text'), f('what', 'text')]),
    {
      line: Line.nullable(),
      asked: z.array(z.string()),
      options: z.record(z.string(), z.string()),
      audit: Audit,
      case: Case,
      turn: Turn,
      phases: Phases,
      queue: z.array(Queued),
      source_thread: z.string().nullable(),
      mirror: Mirror,
    },
  ),
);

// A ledger item's fields that are one column each (the messages it posted are rows of ledger_item_msgs).
export const ITEM_FIELDS: ColumnField[] = inMs(
  typed(without(V3_ITEM_FIELDS, ['msgs']), {
    files: z.array(z.string()),
    card: Card,
    attachments: z.array(Attachment),
    post: Post,
    poll: Any,
    raw_to: RawTo,
    change: Any,
    history: ItemHistory,
  }).concat([f('safe', 'bool'), { ...f('nudge', 'json'), schema: Nudge }, f('approve', 'bool'), f('asker', 'text')]),
);

// A poll's fields that are one column each (its options and voters are rows of poll_options and poll_voters).
export const POLL_FIELDS: ColumnField[] = inMs(without(V4_POLL_FIELDS, ['options']));

// A pull request's fields that are one column each (its labels are rows of pull_labels).
export const PULL_FIELDS: ColumnField[] = inMs(
  typed(without(V4_PULL_FIELDS, ['labels']), {
    review: PullReview.nullable(),
  }),
);

export const SQL_TYPE: Record<ColumnKind, string> = {
  text: 'TEXT',
  real: 'REAL',
  seconds: 'INTEGER',
  ms: 'INTEGER',
  int: 'INTEGER',
  bool: 'INTEGER',
  json: 'TEXT',
};

function encode(field: ColumnField, value: unknown): Cell {
  const bad = (): never => {
    throw new Error(`companion.db: "${field.key}" is ${JSON.stringify(value)}, not a ${field.kind}`);
  };
  if (value === null && field.nullable) return null;
  switch (field.kind) {
    case 'text':
      return typeof value === 'string' ? value : bad();
    case 'real':
    case 'int':
      return typeof value === 'number' && Number.isFinite(value) ? value : bad();
    case 'seconds':
      return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1000) : bad();
    case 'ms':
      return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : bad();
    case 'bool':
      return typeof value === 'boolean' ? Number(value) : bad();
    case 'json':
      return JSON.stringify(field.schema ? field.schema.parse(value) : value);
  }
}

function decode(field: ColumnField, cell: unknown): unknown {
  if (field.kind === 'bool') return Boolean(cell);
  if (field.kind === 'seconds') return Number(cell) / 1000;
  if (field.kind === 'ms') return Number(cell);
  if (field.kind === 'json') {
    const value = JSON.parse(String(cell)) as unknown;
    return field.schema ? field.schema.parse(value) : value;
  }
  return cell;
}

// The record's values by column; NULL for a field it lacks.
export function toColumns(fields: readonly ColumnField[], record: object): Record<string, Cell> {
  const values = record as Row;
  return Object.fromEntries(fields.map((x) => [x.col, values[x.key] === undefined ? null : encode(x, values[x.key])]));
}

// The record a row's columns hold: the fields it has a value for.
export function fromColumns(fields: readonly ColumnField[], row: Row): Row {
  const out: Row = {};
  for (const x of fields) {
    const cell = row[x.col];
    if (cell !== null && cell !== undefined) out[x.key] = decode(x, cell);
    else if (cell === null && x.nullable) out[x.key] = null;
  }
  return out;
}

function columnsOf(client: Database, table: string): Set<string> {
  return new Set((client.query(`pragma table_info("${table}")`).all() as { name: string }[]).map((c) => c.name));
}

interface Move {
  table: string;
  old: string; // the JSON column
  fields: readonly ColumnField[];
  where: string; // the rows that hold some
  fixed?: Record<string, Cell>; // columns every moved row also gets
  retired?: readonly string[]; // JSON keys no column holds on purpose
}

// Moves a table's JSON column into the columns of its fields, reading each row back and comparing it before the column is
// dropped; returns how many rows moved. A key no field names stops it: nothing is left out silently.
function move(client: Database, { table, old, fields, where, fixed = {}, retired = [] }: Move): number {
  if (!columnsOf(client, table).has(old)) return 0;
  const known = new Set(fields.map((x) => x.key));
  const sets = [...fields.map((x) => x.col), ...Object.keys(fixed)].map((c) => `"${c}" = ?`).join(', ');
  const rows = client.query(`select id, "${old}" as old from ${table} where ${where}`).all() as Row[];
  for (const r of rows) {
    const id = String(r['id']);
    const record = JSON.parse(String(r['old'])) as Row;
    const stray = Object.keys(record).filter((k) => !known.has(k) && !retired.includes(k));
    if (stray.length) throw new Error(`companion.db: ${table} ${id} has fields no column holds: ${stray.join(', ')}`);
    const cols = toColumns(fields, record);
    const values = [...fields.map((x) => cols[x.col]), ...Object.values(fixed), id];
    client.query(`update ${table} set ${sets} where id = ?`).run(...(values as never[]));
    const back = client.query(`select * from ${table} where id = ?`).get(id) as Row;
    const want = Object.fromEntries(Object.entries(record).filter(([k]) => known.has(k)));
    // a null value and no value are one thing for a nullable field
    const nonNull = (row: Row): Row => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null));
    if (stableJson(nonNull(fromColumns(fields, back))) !== stableJson(nonNull(want)))
      throw new Error(`companion.db: ${table} ${id} does not read back as it was`);
  }
  client.run(`alter table ${table} drop column "${old}"`);
  return rows.length;
}

export interface Moved {
  tasks: number;
  items: number;
  lines: number;
}

// Moves the tasks' records, the ledger items' data and the thread lines' data into their columns, once; null when it was
// done before. One transaction: a row that does not read back as it was stops it, and nothing is changed.
export function moveToColumns(client: Database, now = Date.now()): Moved | null {
  if (client.query('select 1 from meta where key = ?').get(COLUMNS_STEP)) return null;
  const run = client.transaction((): Moved => {
    const tasks = move(client, {
      table: 'tasks',
      old: 'record',
      fields: V3_TASK_FIELDS,
      where: 'record is not null',
      fixed: { followed: 1 },
      retired: RETIRED_TASK_FIELDS,
    });
    const items = move(client, { table: 'ledger_items', old: 'data', fields: V3_ITEM_FIELDS, where: '1' });
    const lines = move(client, { table: 'thread', old: 'data', fields: LINE_FIELDS, where: '1' });
    const moved = { tasks, items, lines };
    client.query('insert into meta (key, value, at_ms) values (?, ?, ?)').run(COLUMNS_STEP, JSON.stringify(moved), now);
    return moved;
  });
  return run();
}

export interface MovedPollsPulls {
  polls: number;
  pulls: number;
}

// The same for the polls' and the pull requests' data, once; null when it was done before.
export function movePollsPulls(client: Database, now = Date.now()): MovedPollsPulls | null {
  if (client.query('select 1 from meta where key = ?').get(POLLS_PULLS_STEP)) return null;
  const run = client.transaction((): MovedPollsPulls => {
    const polls = move(client, { table: 'polls', old: 'data', fields: V4_POLL_FIELDS, where: '1' });
    const pulls = move(client, { table: 'pulls', old: 'data', fields: V4_PULL_FIELDS, where: '1' });
    const moved = { polls, pulls };
    client
      .query('insert into meta (key, value, at_ms) values (?, ?, ?)')
      .run(POLLS_PULLS_STEP, JSON.stringify(moved), now);
    return moved;
  });
  return run();
}
