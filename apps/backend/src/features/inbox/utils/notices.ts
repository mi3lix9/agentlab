// A person's Docket inbox as it is shown: how an actor and a comment read in a notice, and a notice as the page names it.
// Mentions, replies on issues they follow, issues they follow done or canceled, issues assigned to them or their agents,
// asks from their agents' runs and invitations are the notices service's.
import type { Notice, NoticeActor } from '@agentlab/core/docket';
import type { BoardRow } from '@/features/boards/index.ts';
import { identifier, type IssueRow } from '@/features/issues/index.ts';
import type { NoticeRow } from '@/features/inbox/notices.repository.ts';

const EXCERPT = 160; // characters of a comment a notice carries

export type NoticeKind = 'mention' | 'reply' | 'assigned' | 'ask' | 'invite' | 'status';

// Who an actor key is, as a notice or an ask shows them; `name` is how the key reads to people.
export function actorOf(name: string, key: string): NoticeActor {
  if (key.startsWith('agent:')) {
    const [agent = '', companion] = key.slice('agent:'.length).split('/');
    return { kind: 'agent', name, agent, companion: companion ? name : '' };
  }
  const person = key.startsWith('person:') || key.startsWith('linear:');
  return { kind: person ? 'person' : 'docket', name: key === 'pipeline' ? 'Docket' : name, agent: '', companion: '' };
}

// A comment's first words as plain text: Markdown marks, links and code blocks taken out, on one line.
export function excerptOf(body: string): string {
  const plain = body
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/[*_~`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > EXCERPT ? `${plain.slice(0, EXCERPT - 1).trimEnd()}…` : plain;
}

// What a notice names: its issue, the board that holds it (or the notice itself names), and how its author reads.
export interface NoticeParts {
  issue: IssueRow | undefined;
  board: BoardRow | undefined;
  by: string;
}

// A notice row as the page shows it, with the comment it quotes (none when it is gone).
export function noticeView(
  n: NoticeRow,
  said: { deleted: boolean; body: string } | undefined,
  { issue, board, by }: NoticeParts,
): Notice {
  return {
    id: n.id,
    issue: board && issue ? identifier(board, issue) : '',
    board: board?.key ?? '',
    title: issue?.title ?? board?.name ?? '',
    kind: n.kind,
    by,
    actor: actorOf(by, n.by),
    comment: said && !said.deleted ? n.comment : '',
    excerpt: said && !said.deleted ? excerptOf(said.body) : '',
    canceled: n.canceled,
    at: n.at,
    read: n.read,
  };
}
