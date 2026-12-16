// What a pull decides from what Linear sent and what the board has: pure, so the services only read and write.
import { ESTIMATES } from '@agentlab/core/docket-model';
import type { BoardRow, LinearSettings } from '@/features/boards/index.ts';
import type { ReactionRow } from '@/features/comments/index.ts';
import type { LinkEntryRow, RelationRow } from '@/features/issues/index.ts';
import type { AuthorOf, LinearAttachment, LinearIssue, LinearRelation } from './types.ts';

export const REPAIR_VERSION = 3; // a board whose last full re-sync is older gets one when the service starts
export const BATCH = 50; // issues a re-sync reads at once
export const FRESH_MS = 15 * 60_000; // a Linear comment older than this is history: nobody is told of it
const FIRST_PULL_DAYS = 90;
const OVERLAP_MS = 2 * 60_000;

// Where a pull starts reading: two minutes back from the last change seen, for Linear's clock and late writes (taking
// one twice changes nothing); with none seen, the last 90 days, or the whole team when `all` (an import).
export function since(settings: LinearSettings, now: number, all: boolean): string {
  if (settings.cursor) return new Date(settings.cursor - OVERLAP_MS).toISOString();
  return new Date(all ? 0 : now - FIRST_PULL_DAYS * 86_400_000).toISOString();
}

// The oldest change first, so the cursor only ever moves forward.
export const byUpdate = (issues: LinearIssue[]): LinearIssue[] =>
  issues.toSorted((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));

// Whether a version Linear sent is older than one already seen: a pull's overlap brings back the one it saw (so that
// one is stale too), a re-sync takes it again on purpose.
export const isStale = (seen: number, remote: LinearIssue, fromPull: boolean): boolean => {
  const theirs = Date.parse(remote.updatedAt);
  return seen > 0 && (fromPull ? theirs <= seen : theirs < seen);
};

// The issue's own fields as Linear has them.
export function fieldsOf(board: BoardRow, remote: LinearIssue, project: string) {
  const scale: readonly number[] = ESTIMATES[board.estimates];
  return {
    title: remote.title || '(untitled)',
    body: remote.description,
    priority: remote.priority,
    labels: remote.labels.filter((l) => l.toLowerCase() !== board.linear.label.toLowerCase()),
    estimate: remote.estimate !== null && scale.includes(remote.estimate) ? remote.estimate : null,
    due: remote.dueDate ?? '',
    project,
  };
}

// What a re-sync compares before and after taking an issue, to count the ones it corrected.
export const factsOf = (...parts: unknown[]): string => JSON.stringify(parts);

// Linear's attachments against the issue's link rows: the rows to change, add and drop (one Linear dropped goes here too).
export function linkChanges(rows: LinkEntryRow[], attachments: LinearAttachment[]) {
  const set: { id: string; title: string; pr: LinearAttachment['pr']; linearId: string }[] = [];
  const add: LinearAttachment[] = [];
  for (const a of attachments) {
    const known = rows.find((l) => l.linearId === a.id) ?? rows.find((l) => !l.linearId && l.url === a.url);
    if (!known) add.push(a);
    else if (known.title !== a.title || JSON.stringify(known.pr) !== JSON.stringify(a.pr) || !known.linearId)
      set.push({ id: known.id, title: a.title, pr: a.pr, linearId: a.id });
  }
  const ids = new Set(attachments.map((a) => a.id));
  const drop = rows.filter((l) => l.linearId && !l.gone && !ids.has(l.linearId)).map((l) => l.id);
  return { set, add, drop };
}

// Linear's relations against the issue's relation rows: the rows to change and add, and the ones Linear dropped. `idOf`
// is the board's issue for a Linear id ('' : only Linear has it).
export function relationChanges(rows: RelationRow[], relations: LinearRelation[], idOf: (linearId: string) => string) {
  const set: {
    id: string;
    issue: string;
    to: string;
    ref: LinearRelation['from'] | null;
    type: RelationRow['type'];
    linearId: string;
  }[] = [];
  const add: {
    issue: string;
    type: RelationRow['type'];
    to: string;
    ref: LinearRelation['from'] | null;
    linearId: string;
  }[] = [];
  const seen = new Set<string>();
  for (const r of relations) {
    const type: RelationRow['type'] = r.type === 'blocks' || r.type === 'duplicate' ? r.type : 'related';
    const from = idOf(r.from.id);
    const to = idOf(r.to.id);
    const ref = !from ? r.from : !to ? r.to : null;
    seen.add(r.id);
    const known =
      rows.find((x) => x.linearId === r.id) ??
      rows.find((x) => !x.linearId && x.issue === from && x.to === to && x.type === type);
    if (!known) add.push({ issue: from, type, to, ref, linearId: r.id });
    else if (!known.gone) set.push({ id: known.id, issue: from, to, ref, type, linearId: r.id });
  }
  const drop = rows.filter((x) => x.linearId && !x.gone && !seen.has(x.linearId));
  return { set, add, drop };
}

// Linear's names for the reactions Docket has.
const EMOJI: Record<string, string> = {
  '+1': '👍',
  thumbsup: '👍',
  '-1': '👎',
  thumbsdown: '👎',
  heart: '❤️',
  tada: '🎉',
  smile: '😄',
  confused: '😕',
  eyes: '👀',
  rocket: '🚀',
};

// A comment's reactions in Linear against the ones here: those to add, and the Linear ones taken off there.
export function reactionChanges(
  comment: string,
  remote: { emoji: string; name: string; email: string }[],
  have: ReactionRow[],
  authorOf: AuthorOf,
) {
  const want = new Map<string, ReactionRow>();
  for (const r of remote) {
    const emoji = EMOJI[r.emoji];
    if (!emoji) continue;
    const a = authorOf(r.name, r.email);
    const who = a.kind === 'person' ? `person:${a.email}` : `linear:${a.id}`;
    want.set(`${emoji} ${who}`, { comment, emoji, who, name: a.kind === 'person' ? a.email : a.name });
  }
  const add = [...want].filter(([key]) => !have.some((h) => `${h.emoji} ${h.who}` === key)).map(([, row]) => row);
  const drop = have.filter((h) => h.who.startsWith('linear:') && !want.has(`${h.emoji} ${h.who}`));
  return { add, drop };
}
