// A run as run_view keeps it (a column each) and as the rest of the service reads it (RunRow: its pull request, ask,
// halt and wait as objects, or null).
import type { RunWait } from '@agentlab/core/docket-model';
import type { RunAsk, RunHalt, RunPr, RunRow } from '@/core/utils/docket-runs.ts';
import type { runView } from '@/features/runs/view.schema.ts';

export type RunColumns = typeof runView.$inferSelect;

export type { RunRow };

export function toRun(c: RunColumns): RunRow {
  return {
    id: c.id,
    issue: c.issueId,
    agent: c.agent,
    companion: c.companionId,
    attempt: c.attempt,
    stage: c.stage,
    detail: c.detail,
    picked: c.picked,
    pr: c.prUrl ? { repo: c.prRepo, number: c.prNumber, url: c.prUrl } : null,
    ask: c.askKind ? { kind: c.askKind, text: c.askText, at: c.askMs } : null,
    halt: c.haltState ? { state: c.haltState, why: c.haltWhy, at: c.haltMs } : null,
    wait: c.waitKind ? { why: c.waitKind, until: c.waitUntilMs, ahead: c.waitAhead } : null,
    resumeTo: c.resumeTo,
    stopCause: c.stopCause,
    stopBy: c.stopBy,
    seq: c.seq,
    mergeAt: c.mergeAtMs,
    dismissed: c.dismissed,
    started: c.startedMs,
    updated: c.updatedMs,
  };
}

// The columns of the values `patch` names (a null object clears its columns); the rest are left out.
export function toColumns(patch: Partial<RunRow>): Partial<RunColumns> {
  const out: Partial<RunColumns> = {};
  if (patch.issue !== undefined) out.issueId = patch.issue;
  if (patch.id !== undefined) out.id = patch.id;
  if (patch.agent !== undefined) out.agent = patch.agent;
  if (patch.companion !== undefined) out.companionId = patch.companion;
  if (patch.attempt !== undefined) out.attempt = patch.attempt;
  if (patch.stage !== undefined) out.stage = patch.stage;
  if (patch.detail !== undefined) out.detail = patch.detail;
  if (patch.picked !== undefined) out.picked = patch.picked;
  if (patch.pr !== undefined) Object.assign(out, prColumns(patch.pr));
  if (patch.ask !== undefined) Object.assign(out, askColumns(patch.ask));
  if (patch.halt !== undefined) Object.assign(out, haltColumns(patch.halt));
  if (patch.wait !== undefined) Object.assign(out, waitColumns(patch.wait));
  if (patch.resumeTo !== undefined) out.resumeTo = patch.resumeTo;
  if (patch.stopCause !== undefined) out.stopCause = patch.stopCause;
  if (patch.stopBy !== undefined) out.stopBy = patch.stopBy;
  if (patch.seq !== undefined) out.seq = patch.seq;
  if (patch.mergeAt !== undefined) out.mergeAtMs = patch.mergeAt;
  if (patch.dismissed !== undefined) out.dismissed = patch.dismissed;
  if (patch.started !== undefined) out.startedMs = patch.started;
  if (patch.updated !== undefined) out.updatedMs = patch.updated;
  return out;
}

const prColumns = (pr: RunPr | null) => ({ prRepo: pr?.repo ?? '', prNumber: pr?.number ?? 0, prUrl: pr?.url ?? '' });
const askColumns = (ask: RunAsk | null) => ({
  askKind: ask?.kind ?? '',
  askText: ask?.text ?? '',
  askMs: ask?.at ?? 0,
});
const haltColumns = (halt: RunHalt | null) => ({
  haltState: halt?.state ?? '',
  haltWhy: halt?.why ?? '',
  haltMs: halt?.at ?? 0,
});
const waitColumns = (wait: RunWait | null) => ({
  waitKind: wait?.why ?? '',
  waitUntilMs: wait?.until ?? 0,
  waitAhead: wait?.ahead ?? 0,
});
