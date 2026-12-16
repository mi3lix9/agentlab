// A run as a card shows it: what its agent last reported, with what Docket asked of it since shown over it. Docket never
// writes a stage: an open stop is "stopping" here, an open resume is "queued", an answer sent is no longer asked, and a
// call that did not get through is told (the agent is waited for, the stop is stuck, the answer is asked again).
import { RUNNING } from '@agentlab/core/docket-model';
import type { RequestRow } from '@/features/runs/view.repository.ts';
import type { RunRow } from './rows.ts';

export const STOP_ASK_TEXT = 'It was taken off the agent while it works on it. Stop the run?';

const open = (r: RequestRow | undefined): boolean => r?.state === 'queued' || r?.state === 'sent';
const lastOf = (requests: readonly RequestRow[], kinds: readonly string[]): RequestRow | undefined =>
  requests.findLast((r) => kinds.includes(r.kind));
const running = (run: RunRow): boolean => RUNNING.includes(run.stage);

// A resume asked while the run is over starts it queued again; a start asked again restarts its clock; a start the
// agent did not get makes a queued run wait for the agent.
function startShown(run: RunRow, go: RequestRow | undefined): RunRow {
  if (!go || go.state === 'done') return run;
  let out = run;
  if (go.kind === 'resume' && (out.stage === 'stopped' || out.stage === 'failed')) {
    out = { ...out, stage: 'queued', detail: '', ask: null, halt: null, wait: null };
  }
  if (out.stage !== 'queued') return out;
  if (go.createdMs > out.updated) out = { ...out, updated: go.createdMs, wait: null };
  const missed = go.state === 'refused' || (go.state === 'queued' && go.why !== '');
  return missed && !out.wait ? { ...out, wait: { why: 'agent', until: 0, ahead: 0 } } : out;
}

function stopShown(run: RunRow, stop: RequestRow | undefined): RunRow {
  if (!stop) return run;
  const owners = stop.payload.waitsOwner === true;
  if (owners) {
    const asks = stop.state === 'queued' && running(run) && !run.ask;
    return asks
      ? { ...run, ask: { kind: 'stop', text: stop.payload.askText ?? STOP_ASK_TEXT, at: stop.createdMs } }
      : run;
  }
  if (open(stop) && running(run)) {
    return {
      ...run,
      stage: 'stopping',
      ask: null,
      mergeAt: 0,
      halt: { state: 'requesting', why: '', at: stop.createdMs },
    };
  }
  if (stop.state !== 'refused') return run;
  const halt = { state: 'stuck' as const, why: stop.why, at: stop.createdMs };
  if (running(run)) return { ...run, stage: 'stopping', ask: null, mergeAt: 0, halt };
  const unsettled = run.stage === 'stopping' && (!run.halt || run.halt.state === 'requesting');
  return unsettled ? { ...run, halt } : run;
}

function decideShown(run: RunRow, decide: RequestRow | undefined): RunRow {
  const { ask } = run;
  const answered = decide?.payload.ask === ask?.kind && decide?.payload.askText === ask?.text;
  if (!decide || !ask || !answered) return run;
  if (open(decide)) return { ...run, ask: null };
  if (decide.state !== 'refused') return run;
  const text = `Your answer didn’t get through (${decide.why}): answer again.`;
  return { ...run, ask: { kind: ask.kind, text, at: decide.createdMs } };
}

// `requests`: the run's requests not yet done, the oldest first.
export function shown(run: RunRow, requests: readonly RequestRow[]): RunRow {
  const mine = requests.filter((r) => r.runId === run.id);
  if (!mine.length) return run;
  const started = startShown(run, lastOf(mine, ['start', 'resume']));
  const stopped = stopShown(started, lastOf(mine, ['stop']));
  return decideShown(stopped, lastOf(mine, ['decide']));
}
