// An issue as the agent is told it (the link's IssueBrief), for a run or an @mention.
import type { toAgent } from '@agentlab/core/docket-link';
import type { z } from 'zod';
import type { BoardRow } from '@/features/boards/index.ts';
import type { IssueRow } from './types.ts';
import { identifier } from './identifier.ts';

type Brief = z.input<(typeof toAgent)['startRun']['input']>['issue'];

// `link`: the hub's address of the issue's page.
export function briefOf(issue: IssueRow, board: BoardRow, link: string): Brief {
  return {
    id: issue.id,
    identifier: identifier(board, issue),
    title: issue.title,
    body: issue.body,
    url: link,
    board: { id: board.id, key: board.key, name: board.name },
    labels: issue.labels,
    priority: issue.priority,
  };
}
