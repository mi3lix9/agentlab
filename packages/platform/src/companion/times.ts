// The times the companion's records kept in epoch seconds inside JSON (a turn's, an audit's, a phase's, a mirror's, a
// ledger item's history, the store's documents) are epoch ms, moved once by the step recorded in meta as TIMES_STEP.
// Only the paths below are converted, and only where the value is a number; everything else is left as it is. One
// transaction: every converted value is read back (it must be the old one x 1000 and nothing else may differ) and a
// difference stops it, with nothing changed.
import type { Database } from 'bun:sqlite';
import { stableJson } from '../utils/json.ts';

export const TIMES_STEP = 'v7-times-ms';

// A path into a JSON value, segments by `.`: a key, `*` (every key of an object), `[]` (every item of a list) or `[n]`
// (the n-th item). The empty path is the value itself.
interface Target {
  table: string;
  key: string; // the table's key column
  column: string; // its JSON column
  only?: string; // the key of the one row that holds it (the store's documents)
  paths: readonly string[];
}

const store = (only: string, ...paths: string[]): Target => ({
  table: 'store',
  key: 'key',
  column: 'value',
  only,
  paths,
});
const column = (table: string, name: string, ...paths: string[]): Target => ({ table, key: 'id', column: name, paths });

export const TIME_TARGETS: readonly Target[] = [
  column('tasks', 'audit', 'at'),
  column('tasks', 'turn', 'at', 'ended'),
  column('tasks', 'phases', '[].[1]'),
  column('tasks', 'line', 'since'),
  column('tasks', 'mirror', 'latest', 'posted.[]', 'copies.*.seen_at'),
  column('ledger_items', 'history', '[].[1]'),
  column('ledger_items', 'post', 'poll.closes'),
  column('ledger_items', 'poll', 'closes'),
  column('ledger_items', 'change', 'closes'),
  column('pulls', 'review', 'resumes_at'),
  store('polls', '*.closes', '*.closed'),
  store('drafts', '*.mtime'),
  store('github_people', 'at'),
  store('github_repos', 'at'),
  store('evidence_pruned', ''),
  store('_invite_check', ''),
  store('_drafts_retry', ''),
  store('awaiting_invite', '*.at'),
  store('pending_requests', '*.last'),
  store('review_batch', 'prs.[].began', 'prs.[].ended', 'prs.[].paused'),
  store('review_ended', '[].prs.[].began', '[].prs.[].ended', '[].prs.[].paused'),
  store('review_reruns', '[].began', '[].ended', '[].paused'),
];

type Paths = readonly (readonly string[])[];

const toMs = (seconds: number): number => Math.round(seconds * 1000);
const isSeconds = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const pathsOf = (target: Target): Paths => target.paths.map((p) => (p === '' ? [] : p.split('.')));

// What is left of the paths below `key`, an object's key or a list's index.
function below(paths: Paths, key: string | number): Paths {
  const fits = (segment: string): boolean =>
    typeof key === 'number' ? segment === '[]' || segment === `[${key}]` : segment === '*' || segment === key;
  return paths.flatMap(([head, ...rest]) => (head !== undefined && fits(head) ? [rest] : []));
}

// The value with its numbers at `paths` in ms (a copy); `count.n` counts them.
function convert(value: unknown, paths: Paths, count: { n: number }): unknown {
  if (paths.some((p) => !p.length)) {
    if (!isSeconds(value)) return value;
    count.n += 1;
    return toMs(value);
  }
  if (!paths.length) return value;
  if (Array.isArray(value)) return value.map((x: unknown, i) => convert(x, below(paths, i), count));
  if (isObject(value))
    return Object.fromEntries(Object.entries(value).map(([k, x]) => [k, convert(x, below(paths, k), count)]));
  return value;
}

// Whether `after` is `before` with the numbers at `paths` in ms and nothing else different.
function readsBack(before: unknown, after: unknown, paths: Paths): boolean {
  if (paths.some((p) => !p.length) && isSeconds(before)) return after === toMs(before);
  if (Array.isArray(before) && Array.isArray(after))
    return before.length === after.length && before.every((x: unknown, i) => readsBack(x, after[i], below(paths, i)));
  if (isObject(before) && isObject(after)) {
    const keys = Object.keys(before);
    return (
      keys.length === Object.keys(after).length &&
      keys.every((k) => k in after && readsBack(before[k], after[k], below(paths, k)))
    );
  }
  return stableJson(before) === stableJson(after);
}

export interface MovedTimes {
  rows: number; // JSON values looked at
  values: number; // numbers moved to ms
}

function hasColumn(client: Database, table: string, name: string): boolean {
  return (client.query(`pragma table_info("${table}")`).all() as { name: string }[]).some((c) => c.name === name);
}

// Moves the JSON times above from seconds to ms, once; null when it was done before. `backup` runs first, when anything
// is to change. One transaction: a value that does not read back stops it, and nothing is changed.
export function moveTimesToMs(client: Database, backup: () => void, now = Date.now()): MovedTimes | null {
  if (client.query('select 1 from meta where key = ?').get(TIMES_STEP)) return null;
  backup();
  const run = client.transaction((): MovedTimes => {
    const moved: MovedTimes = { rows: 0, values: 0 };
    for (const target of TIME_TARGETS) {
      if (!hasColumn(client, target.table, target.column)) continue;
      const paths = pathsOf(target);
      const rows = (
        target.only === undefined
          ? client
              .query(
                `select "${target.key}" as k, "${target.column}" as v from "${target.table}" where "${target.column}" is not null`,
              )
              .all()
          : client
              .query(
                `select "${target.key}" as k, "${target.column}" as v from "${target.table}" where "${target.key}" = ?`,
              )
              .all(target.only)
      ) as { k: string; v: string | number | null }[];
      for (const row of rows) {
        if (row.v === null) continue;
        const before = JSON.parse(String(row.v)) as unknown;
        const count = { n: 0 };
        const after = convert(before, paths, count);
        moved.rows += 1;
        if (!count.n) continue;
        const text = JSON.stringify(after);
        if (!readsBack(before, JSON.parse(text) as unknown, paths))
          throw new Error(`companion.db: ${target.table}.${target.column} ${row.k} does not read back in ms`);
        client.query(`update "${target.table}" set "${target.column}" = ? where "${target.key}" = ?`).run(text, row.k);
        moved.values += count.n;
      }
    }
    client.query('insert into meta (key, value, at_ms) values (?, ?, ?)').run(TIMES_STEP, JSON.stringify(moved), now);
    return moved;
  });
  return run();
}
