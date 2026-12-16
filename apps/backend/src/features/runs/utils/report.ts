// The rules of a report from the agent that runs a run: what its chats' halt becomes, where a stopped run can be taken
// back to, and whether it came too late to count.
import { canHalt, RESUME_TO_OF, RUNNING, type Stage } from '@agentlab/core/docket-model';
import type { toDocket } from '@agentlab/core/docket-link';
import type { z } from 'zod';
import type { RunHalt } from '@/features/runs/view.schema.ts';
import type { RequestRow } from '@/features/runs/view.repository.ts';
import type { RunRow } from './rows.ts';

// a report as `report` takes it: its `at` already in Docket's epoch ms (the link handler converts the agent's seconds)
export type Report = z.output<(typeof toDocket)['report']['input']>;

// A stopping, stopped or failed run's chats after a report: they move only along HALTS, and a report older than the
// halt kept (reports are jobs, so they may come out of order) leaves it as it is; or why it cannot be taken.
export function haltAfter(run: RunRow, input: Report): { halt: RunHalt | null } | { conflict: string } {
  if (input.stage !== 'stopping' && input.stage !== 'stopped' && input.stage !== 'failed') return { halt: null };
  const goesOn = run.stage === input.stage || (run.stage === 'stopping' && input.stage === 'stopped');
  const kept = goesOn ? run.halt : null;
  if (input.stage === 'stopped' && input.halt?.state !== 'halted' && run.stage !== 'stopped') {
    return { conflict: 'A run is stopped only once its chats were seen settled.' };
  }
  if (!input.halt) return { halt: kept };
  if (kept && kept.at > input.atMs) return { halt: kept };
  if (!canHalt(kept?.state ?? null, input.halt.state)) {
    return { conflict: `A run's chats can’t go from ${kept?.state ?? 'none'} to ${input.halt.state}.` };
  }
  return { halt: { state: input.halt.state, why: input.halt.why, at: input.atMs } };
}

// Where a stopped or failed run can be taken back to, as the report says it (an agent from before says only what its
// issue can be resumed to).
export function resumeToOf(input: Report): Partial<Pick<RunRow, 'resumeTo'>> {
  if (input.resumeTo !== undefined) return { resumeTo: input.resumeTo };
  return input.resumable !== undefined ? { resumeTo: RESUME_TO_OF[input.resumable] } : {};
}

// Its stop still going, said before the report that saw it settled (reports are jobs: they may come out of order); and
// a running stage said before the agent saw the stop asked here.
export function late(run: RunRow, stage: Stage, pending: readonly RequestRow[]): boolean {
  if (run.stage === 'stopped' && stage === 'stopping') return true;
  if (!RUNNING.includes(stage)) return false;
  const stopping = pending.some(
    (r) => r.kind === 'stop' && !r.payload.waitsOwner && (r.state === 'queued' || r.state === 'sent'),
  );
  return run.stage === 'stopping' || stopping;
}
