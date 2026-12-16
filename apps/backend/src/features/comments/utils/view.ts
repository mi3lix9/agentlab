// The comments and reactions as people see them, from rows and the names already looked up.
import { linearName } from './author.ts';
import type { CommentRow, CommentView, ReactionRow, ReactionView } from './types.ts';

// A comment's reactions by emoji, with whether `viewer` (an actor key) is among them; `nameOf` tells who reacted.
export function reactionViews(rows: ReactionRow[], nameOf: (r: ReactionRow) => string, viewer: string): ReactionView[] {
  const out = new Map<string, { people: string[]; mine: boolean }>();
  for (const r of rows) {
    const was = out.get(r.emoji) ?? { people: [], mine: false };
    out.set(r.emoji, { people: [...was.people, nameOf(r)], mine: was.mine || r.who === viewer });
  }
  return [...out].map(([emoji, r]) => ({ emoji, ...r }));
}

export function commentView(
  c: CommentRow,
  names: { author: string; resolvedBy: string },
  reactions: ReactionView[],
): CommentView {
  return {
    id: c.id,
    parent: c.parent,
    body: c.body,
    author: c.author,
    authorName: linearName(c.author) ?? names.author,
    created: c.created,
    edited: c.edited,
    deleted: c.deleted,
    reactions,
    mentions: c.mentions,
    linear: c.linearId !== '',
    resolved: c.resolved,
    resolvedBy: c.resolvedBy ? names.resolvedBy : '',
  };
}
