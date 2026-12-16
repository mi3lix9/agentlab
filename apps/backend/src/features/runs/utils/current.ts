// An issue's current run: its newest, as a card shows it. One that is over while its issue sits in Backlog or Ready is
// not current: it was moved back to be run again.
import type { StatusOf } from '@/features/boards/index.ts';
import type { IssueRow } from '@/features/issues/index.ts';
import { isRunning } from '@/core/utils/docket-runs.ts';
import type { RunRow } from './rows.ts';

export function movedBack(statusOf: StatusOf, issue: Pick<IssueRow, 'board' | 'status'>, run: RunRow): boolean {
  if (isRunning(run)) return false;
  const role = statusOf(issue.board, issue.status)?.role;
  return role === 'ready' || role === 'backlog';
}
