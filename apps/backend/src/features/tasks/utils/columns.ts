import {
  ITEM_FIELDS,
  LINE_FIELDS,
  TASK_FIELDS,
  fromColumns,
  toColumns,
  type Json,
  type LedgerRow,
  type LineRow,
} from '@agentlab/platform/companion';
import { z } from 'zod';
import type { CardRow, ledgerItemMsgs, ledgerItems, tasks, thread } from '@/features/tasks/schema.ts';
import { CaseSummary, Party, Pause, Retry, Route } from './shapes.ts';

export type ItemInsert = typeof ledgerItems.$inferInsert;
export type ItemMsgInsert = typeof ledgerItemMsgs.$inferInsert;
export type LineInsert = typeof thread.$inferInsert;
export type TaskInsert = typeof tasks.$inferInsert;
type TaskRow = typeof tasks.$inferSelect;

const Spots = z.array(z.tuple([z.string(), z.string()]));

// A card's columns to write on its task's row (all but the row's id).
export function cardColumns(card: CardRow): Omit<CardRow, 'id'> {
  const { id: _id, ...columns } = card;
  return columns;
}

// A task's record as its columns: a field the card also names is that column, a party, a summary, a pause and a retry are
// several, and the record's list of pull requests is rows of task_prs (the second part).
export function recordColumns(record: Json): [Partial<TaskInsert>, string[]] {
  const route = Route.optional().parse(record['route']);
  const party = Party.optional().parse(record['party']);
  const summary = CaseSummary.optional().parse(record['summary']);
  const paused = Pause.optional().parse(record['paused']);
  const retry = Retry.optional().parse(record['retry']);
  const ended = typeof record['ended'] === 'string' ? Date.parse(record['ended']) : Number.NaN;
  const columns: Partial<TaskInsert> = {
    ...(toColumns(TASK_FIELDS, record) as Partial<TaskInsert>),
    ...(typeof record['thread'] === 'string' ? { threadId: record['thread'] } : {}),
    source: typeof record['source'] === 'string' ? record['source'] : '',
    phase: typeof record['phase'] === 'string' ? (record['phase'] as TaskInsert['phase']) : '',
    pollId: typeof record['poll'] === 'string' ? record['poll'] : null,
    endedMs: Number.isFinite(ended) ? ended : null,
    party: party?.kind ?? 'owner',
    partyUser: party?.user ?? null,
    summary: summary?.text ?? '',
    summaryCount: summary?.count ?? null,
    summaryMs: summary?.at ?? null,
    pausedMs: paused?.at ?? null,
    resumesAtMs: paused?.resumes_at ?? null,
    pausedRun: paused?.run ?? null,
    pausedWhy: paused?.why ?? null,
    pausedToldMs: paused?.told ?? null,
    pausedCheckedMs: paused?.checked ?? null,
    retryState: retry?.state ?? null,
    retryCount: retry?.count ?? null,
    retryMs: retry?.at ?? null,
  };
  if (route) Object.assign(columns, { project: route.project, routeBy: route.by, routeWhy: route.why });
  const prs = z.array(z.string()).optional().parse(record['prs']) ?? [];
  return [columns, prs];
}

// The record a task's row holds, with the pull requests it mentions.
export function recordOf(row: TaskRow, prs: readonly string[]): Json {
  const record: Json = {
    ...fromColumns(TASK_FIELDS, row),
    thread: row.threadId,
    route: { project: row.project, by: row.routeBy, why: row.routeWhy },
    prs: [...prs],
  };
  if (row.source) record['source'] = row.source;
  if (row.phase) record['phase'] = row.phase;
  if (row.pollId !== null) record['poll'] = row.pollId;
  if (row.endedMs !== null) record['ended'] = new Date(row.endedMs).toISOString();
  if (row.partyUser !== null) record['party'] = { kind: row.party, user: row.partyUser };
  if (row.summaryCount !== null)
    record['summary'] = { text: row.summary, count: row.summaryCount, at: row.summaryMs ?? 0 };
  if (row.pausedMs !== null) {
    record['paused'] = {
      at: row.pausedMs,
      resumes_at: row.resumesAtMs,
      run: row.pausedRun,
      why: row.pausedWhy ?? 'limit',
      ...(row.pausedToldMs === null ? {} : { told: row.pausedToldMs }),
      ...(row.pausedCheckedMs === null ? {} : { checked: row.pausedCheckedMs }),
    };
  }
  if (row.retryState !== null)
    record['retry'] = { state: row.retryState, count: row.retryCount ?? 0, at: row.retryMs ?? 0 };
  return record;
}

// A ledger item's row as the table holds it, and the messages it posted (the item's `msgs`) as rows of their own.
export function itemInsert(row: LedgerRow): [ItemInsert, [string, string][]] {
  const { data, ...own } = row;
  const { msgs, ...rest } = data;
  const spots = Spots.nullable().optional().parse(msgs) ?? [];
  return [{ ...own, ...toColumns(ITEM_FIELDS, rest) }, spots];
}

// A thread line as its row.
export function lineInsert(row: LineRow, updated: number): LineInsert {
  const { data, ...own } = row;
  return { ...own, ...toColumns(LINE_FIELDS, data), updated };
}
