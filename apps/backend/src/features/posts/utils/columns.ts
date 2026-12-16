import { POLL_FIELDS, toColumns, type PollRow } from '@agentlab/platform/companion';
import type { PollInsert } from '../schema.ts';

// A poll as its row: its own columns, and a column for each field of POLL_FIELDS (its options are rows of their own).
export function pollInsert(p: PollRow, updated: number): PollInsert {
  const { id, task, open, closes, options: _options, ...fields } = p;
  return { id, task, open, closes, updated, ...toColumns(POLL_FIELDS, fields) };
}
