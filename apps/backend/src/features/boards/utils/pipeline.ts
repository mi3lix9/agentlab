// A board's pipeline settings as the board carries them: the defaults for a board with no row, and a row as settings.
import type { boardPipeline, PipelineSettings } from '@/features/boards/schema.ts';

export const DEFAULT_PIPELINE: PipelineSettings = {
  on: true,
  start: 'auto',
  plans: 'risky',
  merge: 'ask',
  rounds: 3,
  wip: 3,
  repo: '',
  agent: '',
  autoPickup: false,
};

export function pipelineOf(row: typeof boardPipeline.$inferSelect | null): PipelineSettings {
  if (!row) return DEFAULT_PIPELINE;
  return {
    on: row.on,
    start: row.start,
    plans: row.plans,
    merge: row.merge,
    rounds: row.rounds,
    wip: row.wip,
    repo: row.repo,
    agent: row.agent,
    autoPickup: row.autoPickup,
  };
}

// The row's columns for settings: the optional ones always have a value.
export function pipelineValues(pipeline: PipelineSettings) {
  return { ...pipeline, agent: pipeline.agent ?? '', autoPickup: pipeline.autoPickup ?? false };
}
