// The agent's owner OKs an issue's text before a run when someone else wrote it or changed it since they did.
import { actorKey } from '@agentlab/core/docket-model';
import { sameWords, textOf, type IssueRow, type PendingStart } from '@/features/issues/index.ts';

// who, as an ask's `about` ('' who: unknown); undefined when the text is the owner's.
export function unapprovedBy(issue: IssueRow, owner: string): PendingStart['about'] {
  if (issue.approved?.by === owner && sameWords(issue.approved.text, textOf(issue))) return undefined;
  const who = issue.approved?.by ? `person:${issue.approved.by}` : issue.linearId ? '' : actorKey(issue.creator);
  return { reason: 'text', who };
}

// An ask's reason in words; `name`: how its `who` is shown now ('' : unknown).
export function startWords(about: NonNullable<PendingStart['about']>, name: string): string {
  if (about.reason === 'readied') return `${name} readied it.`;
  if (about.reason === 'board') return 'The board starts runs on your Start.';
  return `${name || 'Someone else'} wrote it: it runs on this text, as it is now.`;
}
