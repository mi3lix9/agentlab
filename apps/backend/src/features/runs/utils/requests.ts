// What happens to a request after it is made: its dispatch job's tries (sent, missed, refused for good), and what the
// agent's reports show of it (done).
import { RUNNING } from '@agentlab/core/docket-model';
import { apply, can, restore } from '@agentlab/platform/utils/machine';
import { requestMachine, type RequestEvent } from '@/features/runs/request.machine.ts';
import type { RequestRow } from '@/features/runs/view.repository.ts';
import type { RunRow } from './rows.ts';

const snapshotOf = (r: RequestRow) => restore(requestMachine, r.state, { kind: r.kind, why: r.why, sentMs: r.sentMs });

// Whether the request's state takes the event.
export const takes = (r: RequestRow, event: RequestEvent): boolean => can(requestMachine, snapshotOf(r), event);

// The request after the event, as its machine moves it (IllegalStateError when its state does not take it).
export function moved(r: RequestRow, event: RequestEvent): RequestRow {
  const next = apply(requestMachine, snapshotOf(r), event);
  return { ...r, state: next.value, why: next.context.why, sentMs: next.context.sentMs };
}

// Who asked, as the request names it: a person, or the board's own rules (a slot freed, a move, an archive).
export function causeOf(by: string): RequestRow['cause'] {
  return by.startsWith('person:') ? 'person' : 'board';
}

export const isOpen = (r: RequestRow): boolean => r.state === 'queued' || r.state === 'sent';

// What a report taken settles of the run's open requests, as `[request id, event]`: a stop is done once the run is
// over; a start or resume once it is not; an answer once the run no longer asks what it answered.
export function settled(
  before: RunRow,
  after: RunRow,
  pending: readonly RequestRow[],
): { id: string; event: RequestEvent }[] {
  const over = !RUNNING.includes(after.stage) && after.stage !== 'stopping';
  const out: { id: string; event: RequestEvent }[] = [];
  for (const r of pending) {
    if (!isOpen(r)) continue;
    if (r.kind === 'stop' && r.payload.waitsOwner && over) {
      out.push({ id: r.id, event: { type: 'refused', why: 'the run ended' } }); // nothing left to stop
      continue;
    }
    const answered =
      r.kind === 'decide' &&
      (after.stage !== before.stage || after.ask?.kind !== r.payload.ask || after.ask?.text !== r.payload.askText);
    const taken =
      (r.kind === 'stop' && !r.payload.waitsOwner && over) ||
      ((r.kind === 'start' || r.kind === 'resume') && RUNNING.includes(after.stage)) ||
      answered;
    if (taken) out.push({ id: r.id, event: { type: 'taken' } });
  }
  return out;
}
