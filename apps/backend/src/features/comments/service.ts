// The comments as the rest of the service reads them: one by its id, an issue's with their threads, how many each
// issue has and the reactions on them. Writing one is edit.service.ts.
import { Context, Effect, Layer } from 'effect';
import { IssuesService } from '@/features/issues/index.ts';
import { CommentsRepository } from './repository.ts';
import { authorKey } from './utils/author.ts';
import { shownIn } from './utils/thread.ts';
import type { CommentRow, CommentView, ReactionRow, ReactionView } from './utils/types.ts';
import { commentView, reactionViews } from './utils/view.ts';

export class CommentsService extends Context.Service<
  CommentsService,
  {
    readonly byId: (id: string) => Effect.Effect<CommentRow | undefined>;
    // the comment Linear knows by this id
    readonly byLinearId: (linearId: string) => Effect.Effect<CommentRow | undefined>;
    readonly ofIssue: (issue: string) => Effect.Effect<CommentRow[]>;
    // the comments that start a thread
    readonly threadsOf: (issue: string) => Effect.Effect<CommentRow[]>;
    readonly replies: (issue: string, root: string) => Effect.Effect<CommentRow[]>;
    readonly count: (issue: string) => Effect.Effect<number>;
    // count() for many issues at once, by issue id (only those with a comment)
    readonly counts: (issues: string[]) => Effect.Effect<Map<string, number>>;
    readonly reactionsOf: (comment: string) => Effect.Effect<ReactionRow[]>;
    readonly reactionOf: (comment: string, emoji: string, who: string) => Effect.Effect<ReactionRow | undefined>;
    readonly hasEmoji: (comment: string, emoji: string) => Effect.Effect<boolean>;
    // a comment's reactions by emoji, with whether `viewer` (an actor key) is among them
    readonly reactionsView: (comment: string, viewer?: string) => Effect.Effect<ReactionView[]>;
    // an issue's comments as people see them: a deleted one stays (empty) while its thread has replies
    readonly commentsOf: (issue: string, viewer?: string) => Effect.Effect<CommentView[]>;
    readonly authorKey: typeof authorKey;
  }
>()('agentlab/comments/CommentsService') {
  static readonly make = Effect.gen(function* make() {
    const repo = yield* CommentsRepository;
    const issues = yield* IssuesService;
    const reactionsView = (comment: string, viewer = '') =>
      Effect.gen(function* reactionsView() {
        const rows = yield* repo.reactionsOf(comment);
        // someone only Linear knows is named as Linear gave them
        const names = new Map<string, string>();
        for (const r of rows) names.set(r.who, r.who.startsWith('linear:') ? r.name : yield* issues.nameOf(r.who));
        return reactionViews(rows, (r) => names.get(r.who) ?? r.name, viewer);
      });
    return {
      byId: repo.byId,
      byLinearId: repo.byLinearId,
      ofIssue: repo.ofIssue,
      threadsOf: repo.threadsOf,
      replies: repo.replies,
      count: (issue) => Effect.map(repo.counts([issue]), (counts) => counts.get(issue) ?? 0),
      counts: repo.counts,
      reactionsOf: repo.reactionsOf,
      reactionOf: repo.reactionOf,
      hasEmoji: repo.hasEmoji,
      reactionsView,
      commentsOf: (issue, viewer = '') =>
        Effect.gen(function* commentsOf() {
          const views: CommentView[] = [];
          for (const c of shownIn(yield* repo.ofIssue(issue))) {
            const author = c.author.kind === 'linear' ? '' : yield* issues.nameOf(authorKey(c.author));
            const resolvedBy = c.resolvedBy ? yield* issues.nameOf(c.resolvedBy) : '';
            views.push(commentView(c, { author, resolvedBy }, yield* reactionsView(c.id, viewer)));
          }
          return views;
        }),
      authorKey,
    } satisfies CommentsService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(CommentsRepository.layer));
}
