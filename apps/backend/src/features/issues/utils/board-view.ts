// What people see of a board, as far as the issues alone decide it: which closed ones its window shows, how a page of
// them is cut, what is counted of the open ones, and when the view has changed.
import type { Counts } from '@agentlab/core/docket';
import { RUNNING, isClosedType } from '@agentlab/core/docket-model';
import type { StatusRow } from '@/features/boards/index.ts';
import type { RunRow } from '@/core/utils/docket-runs.ts';
import type { IssueRow } from './types.ts';

export const CLOSED_DAYS = 14; // a board shows the issues closed in these last days; older ones are paged
export const CLOSED_PAGE = 50;
export const DAY_MS = 86_400_000;

// When a closed issue was closed: when it came into its status, or Linear's last change of it when that was sooner
// (one pulled from Linear came into its status when it was pulled).
export function closedAt(issue: IssueRow): number {
  const linear = issue.linearSeen || Number.NaN;
  return Number.isNaN(linear) ? issue.entered : Math.min(issue.entered, linear);
}

export function closedIds(all: { id: string; type: string }[]): Set<string> {
  return new Set(all.filter((s) => isClosedType(s.type)).map((s) => s.id));
}

// What a board's issues count as: open, ready, working, in review and waiting on a person.
export function countsOf(statuses: StatusRow[], live: IssueRow[], runs: Map<string, RunRow>): Counts {
  const roles = new Map(statuses.map((s) => [s.id, s]));
  const out: Counts = { open: 0, ready: 0, working: 0, review: 0, waiting: 0 };
  for (const i of live) {
    const s = roles.get(i.status);
    if (s && !isClosedType(s.type)) out.open++;
    if (s?.role === 'ready') out.ready++;
    if (s?.role === 'working') out.working++;
    if (s?.role === 'review') out.review++;
    const run = runs.get(i.id);
    if (i.start?.state === 'ask' || (run && RUNNING.includes(run.stage) && run.ask)) out.waiting++;
  }
  return out;
}

// Where a page of closed issues starts: "<closed at>:<id>" ('' : the board's window start).
export function pageStart(before: string, now: number): [number, string] {
  return before
    ? [Number(before.slice(0, before.indexOf(':'))), before.slice(before.indexOf(':') + 1)]
    : [now - CLOSED_DAYS * DAY_MS, ''];
}

// The closed issues closed before `at` (or at it, with a lesser id), newest first.
export function closedBefore(closed: IssueRow[], at: number, id: string): { issue: IssueRow; at: number }[] {
  return closed
    .map((issue) => ({ issue, at: closedAt(issue) }))
    .filter((c) => c.at < at || (c.at === at && c.issue.id < id))
    .sort((a, b) => b.at - a.at || (a.issue.id < b.issue.id ? 1 : a.issue.id > b.issue.id ? -1 : 0));
}

// `since` moves every call: left out, so the version only changes when the shown issues or anything else does.
export function versionOf(rest: object, older: number): string {
  return Bun.hash(JSON.stringify([rest, older])).toString(36);
}
