// What list_issues and list_my_issues are filtered, ordered and paged by.
import { handleOf, priorityRank } from '@agentlab/core/docket-model';
import { Effect } from 'effect';
import { assignedTo, type AgentWho } from '@/features/boards/index.ts';
import { McpRefused } from '@/features/docket-mcp/errors.ts';
import type { IssueRow } from '@/features/issues/index.ts';

const DAY = 86_400_000;

// A time back from `now`: an ISO date or time, or a duration such as -P7D, P2W or PT12H.
export function sinceOf(now: number, text: string): Effect.Effect<number, McpRefused> {
  const d = /^-?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/i.exec(text);
  if (d && /\d/.test(text)) {
    const [, w = '0', days = '0', h = '0', m = '0'] = d;
    return Effect.succeed(
      now - (Number(w) * 7 * DAY + Number(days) * DAY + Number(h) * 3_600_000 + Number(m) * 60_000),
    );
  }
  const at = Date.parse(text);
  if (Number.isNaN(at)) {
    return Effect.fail(
      new McpRefused({ message: 'updated_since is a date (2026-11-30), a time, or a duration (-P7D).' }),
    );
  }
  return Effect.succeed(at);
}

// `email`: whom the word names when it is a person's handle.
export function assigneeFilter(who: AgentWho, raw: string, email: string | undefined): (i: IssueRow) => boolean {
  const ref = handleOf(raw);
  if (ref === 'me') return (i) => assignedTo(i, who.agent);
  if (ref === 'none' || ref === '') return (i) => !i.assignee && !i.linearAssignee;
  if (ref === 'agents') return (i) => i.assignee?.kind === 'agent';
  // a person's handle, an agent's id or a companion's handle may be the same word: any of them matches
  return (i) =>
    (i.assignee?.kind === 'person' && i.assignee.email === email) ||
    (i.assignee?.kind === 'agent' && (i.assignee.agent === ref || i.assignee.companion === ref)) ||
    (!i.assignee && i.linearAssignee?.name.toLowerCase() === ref);
}

// The issues in the order asked for.
export function ordered(found: IssueRow[], order: string): IssueRow[] {
  return found.toSorted((a, b) => {
    if (order === 'priority') return priorityRank(a.priority) - priorityRank(b.priority) || b.updated - a.updated;
    return order === 'created' ? b.created - a.created : b.updated - a.updated;
  });
}
