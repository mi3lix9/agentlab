// An issue's comments between Docket and Linear: Linear's taken in (their reactions and resolved threads too), and the
// ones Linear lacks sent.
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import type { BoardRow, LinearPerson } from '@/features/boards/index.ts';
import { CommentsEditService, CommentsService, type CommentRow } from '@/features/comments/index.ts';
import { IssuesService, type IssueRow } from '@/features/issues/index.ts';
import { LinearBoardService } from './board.service.ts';
import type { LinearUnreachable } from './errors.ts';
import type { LinearFailure } from './utils/failures.ts';
import { FRESH_MS, reactionChanges } from './utils/pull.ts';
import type { AuthorOf, LinearApi, LinearCommentRow, LinearIssue } from './utils/types.ts';

export interface LinearCommentsApi {
  // Linear's comments on the issue taken as they are: new ones made here, edited ones changed, reactions and threads
  // resolved or opened again followed; the people on the board told of a fresh one
  readonly take: (
    board: BoardRow,
    issue: IssueRow,
    remote: LinearIssue,
    me: LinearPerson,
  ) => Effect.Effect<void, LinearFailure>;
  // the issue's comments Linear lacks: people's, and agents' their owners shared, new, edited or deleted since; then
  // threads resolved or opened again here
  readonly push: (api: LinearApi, issue: string, remote: string) => Effect.Effect<void, LinearUnreachable>;
}

export class LinearCommentsService extends Context.Service<LinearCommentsService, LinearCommentsApi>()(
  'agentlab/linear/LinearCommentsService',
) {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const comments = yield* CommentsService;
    const edit = yield* CommentsEditService;
    const issues = yield* IssuesService;
    const linear = yield* LinearBoardService;

    // the authors of these Linear people, asked at once so the one that tells them apart needs no Effect
    const authorsOf = (board: BoardRow, me: LinearPerson, people: { name: string; email: string }[]) =>
      Effect.gen(function* authorsOf() {
        const found = new Map<string, Effect.Success<ReturnType<typeof linear.authorOf>>>();
        for (const p of people) found.set(`${p.name}\n${p.email}`, yield* linear.authorOf(board, me, p.name, p.email));
        const of: AuthorOf = (name, email) =>
          found.get(`${name}\n${email}`) ?? { kind: 'linear', id: email || name, name };
        return of;
      });

    // a thread resolved or opened again in Linear follows here; one changed only here waits for its push
    const takeResolved = (row: CommentRow, c: LinearCommentRow, replied: boolean, authorOf: AuthorOf) =>
      Effect.gen(function* takeResolved() {
        const there = c.resolvedAt !== '';
        if (there === row.linearResolved && !replied) return;
        const a = authorOf(c.resolvedByName, c.resolvedByEmail);
        // someone only Linear has is shown by name
        const by = a.kind === 'person' ? comments.authorKey(a) : a.id ? `linear:${a.name || a.id}` : 'linear';
        yield* edit.patch(
          row.id,
          there
            ? { resolved: Date.parse(c.resolvedAt) || now(), resolvedBy: by, linearResolved: true }
            : { resolved: 0, resolvedBy: '', linearResolved: false },
        );
      });

    // Linear's reactions on a comment, the emoji Docket has; ones taken off in Linear go here too
    const takeReactions = (comment: string, remote: LinearCommentRow['reactions'], authorOf: AuthorOf) =>
      Effect.gen(function* takeReactions() {
        const { add, drop } = reactionChanges(comment, remote, yield* comments.reactionsOf(comment), authorOf);
        for (const row of add) yield* edit.addReaction(row);
        for (const h of drop) yield* edit.removeReaction(comment, h.emoji, h.who);
      });

    return {
      take: (board, issue, remote, me) =>
        Effect.gen(function* take() {
          const people = remote.comments.flatMap((c) => [
            { name: c.userName, email: c.userEmail },
            { name: c.resolvedByName, email: c.resolvedByEmail },
            ...c.reactions,
          ]);
          const authorOf = yield* authorsOf(board, me, people);
          const replied = new Set<string>(); // threads a reply from Linear just opened again here
          for (const c of remote.comments.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))) {
            let row = yield* comments.byLinearId(c.id);
            if (row?.author.kind === 'linear' && !row.linearPending && row.body !== c.body.trim() && c.body.trim()) {
              yield* edit.patch(row.id, { body: c.body.trim(), edited: now() });
            }
            if (!row && c.body.trim()) {
              const parent = c.parentId ? yield* comments.byLinearId(c.parentId) : undefined;
              const created = Date.parse(c.createdAt) || now();
              row = yield* edit.insertComment(
                issue,
                authorOf(c.userName, c.userEmail),
                c.body,
                parent?.issue === issue.id ? parent.id : '',
                { created, linearId: c.id },
              );
              if (row.parent) replied.add(row.parent);
              if (now() - created < FRESH_MS) yield* edit.tellFollowers(issue, board, row, new Set());
            }
            if (row) yield* takeReactions(row.id, c.reactions, authorOf);
          }
          for (const c of remote.comments) {
            const row = c.parentId ? undefined : yield* comments.byLinearId(c.id);
            if (row) yield* takeResolved(row, c, replied.has(row.id), authorOf);
          }
        }),
      push: (api, issue, remote) =>
        Effect.gen(function* push() {
          const rows = (yield* comments.ofIssue(issue))
            .filter((c) => c.author.kind === 'person' || c.shared)
            .sort((a, b) => a.created - b.created);
          for (const c of rows) {
            const name = c.author.kind === 'linear' ? c.author.name : yield* issues.actorName(c.author);
            const body = `**${name}:** ${c.body}`;
            if (!c.linearId && !c.deleted) {
              const parent = c.parent ? yield* comments.byId(c.parent) : undefined;
              const id = yield* api.createComment(remote, body, parent?.linearId || undefined);
              yield* edit.patch(c.id, { linearId: id, linearPending: '' });
            } else if (c.linearPending === 'delete') {
              yield* api.deleteComment(c.linearId);
              yield* edit.patch(c.id, { linearPending: '' });
            } else if (c.linearPending === 'update' && !c.deleted) {
              yield* api.updateComment(c.linearId, body);
              yield* edit.patch(c.id, { linearPending: '' });
            }
          }
          // threads resolved or opened again here, Linear's own ones too
          for (const t of yield* comments.threadsOf(issue)) {
            const resolved = t.resolved > 0;
            if (!t.linearId || t.deleted || resolved === t.linearResolved) continue;
            yield* resolved ? api.resolveComment(t.linearId) : api.unresolveComment(t.linearId);
            yield* edit.patch(t.id, { linearResolved: resolved });
          }
        }),
    } satisfies LinearCommentsService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(LinearBoardService.layer));
}
