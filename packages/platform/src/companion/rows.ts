// A task's ledger items as rows of companion.db and back: the one mapping the companion's saves and the v2 fold both use.
// Times are epoch ms in the companion's records and in the rows.
import { ITEM_KINDS, ITEM_STATES } from '@agentlab/core/companion-model';
import type { ItemKind, ItemState } from '@agentlab/core/companion-model';
import { ITEM_FIELDS, fromColumns } from './columns.ts';
import type { Json } from './tables.ts';

// A ledger item as a row: its columns, and the item's other fields as `data`.
export interface LedgerRow {
  id: string;
  taskId: string;
  seq: number;
  kind: ItemKind;
  state: ItemState;
  atMs: number;
  updatedMs: number;
  data: Json;
}

// An item's fields that are columns of its row; the rest is its data.
const ITEM_COLUMNS = new Set(['id', 'kind', 'state', 'at', 'updated']);

const isKind = (v: unknown): v is ItemKind => ITEM_KINDS.includes(v as ItemKind);
const isState = (v: unknown): v is ItemState => ITEM_STATES.includes(v as ItemState);
const ms = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);

// A ledger item of task `taskId` as its row; undefined for one with no whole-number id or a kind or state no ledger
// names.
export function ledgerRow(taskId: string, item: Json, nowMs = Date.now()): LedgerRow | undefined {
  const seq = Number(item['id']);
  const { kind, state } = item;
  if (!Number.isInteger(seq) || !isKind(kind) || !isState(state)) return undefined;
  const atMs = ms(item['at']) ?? nowMs;
  return {
    id: `${taskId}#${seq}`,
    taskId,
    seq,
    kind,
    state,
    atMs,
    updatedMs: ms(item['updated']) ?? atMs,
    data: Object.fromEntries(Object.entries(item).filter(([k]) => !ITEM_COLUMNS.has(k))),
  };
}

// The item a ledger_items row holds: `row` has the table's columns by their properties (seq, kind, state, atMs, updatedMs
// and the item's own fields by their column names), and `msgs` (the rows of ledger_item_msgs) when it posted some.
export function itemFromRow(row: Json): Json {
  const msgs = row['msgs'];
  return {
    ...fromColumns(ITEM_FIELDS, row),
    ...(Array.isArray(msgs) && msgs.length ? { msgs } : {}),
    id: String(row['seq']),
    kind: row['kind'],
    state: row['state'],
    at: Number(row['atMs']),
    updated: Number(row['updatedMs']),
  };
}
