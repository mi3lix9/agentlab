// A board as the service works with it: its row with its pipeline and Linear settings, and the rows of a new one.
import { oneLine } from '@agentlab/core/text-rules';
import type { BoardKind, EstimateScale } from '@agentlab/core/docket-model';
import type { LinearSettings, PipelineSettings } from '@/features/boards/schema.ts';
import { LINEAR_OFF } from './linear.ts';
import { DEFAULT_PIPELINE } from './pipeline.ts';
import type { BoardColumns, BoardRow } from './types.ts';

export function boardWith(columns: BoardColumns, pipeline: PipelineSettings, linear: LinearSettings): BoardRow {
  return { ...columns, pipeline, linear };
}

export function newBoard(id: string, kind: BoardKind, key: string, name: string, owner: string, now: number): BoardRow {
  return {
    id,
    kind,
    key,
    name,
    description: '',
    owner,
    nextNumber: 1,
    estimates: 'fibonacci',
    pipeline: DEFAULT_PIPELINE,
    linear: LINEAR_OFF,
    archived: false,
    created: now,
  };
}

// The columns that change when a board is edited: only what was given.
export function boardEdits(values: {
  key?: string | undefined;
  name?: string | undefined;
  description?: string | undefined;
  estimates?: EstimateScale | undefined;
}) {
  return {
    ...(values.key ? { key: values.key } : {}),
    ...(values.name ? { name: oneLine(values.name) } : {}),
    ...(values.description === undefined ? {} : { description: values.description }),
    ...(values.estimates ? { estimates: values.estimates } : {}),
  };
}
