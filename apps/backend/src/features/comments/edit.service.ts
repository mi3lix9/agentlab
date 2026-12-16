// Comments as people and agents write them: @mentions resolved at write (a person on the board gets a notice, one not
// on a team board an invitation for its owners to accept; the writer's own companions run on the writer's agent),
// edits and deletes of one's own, reactions, resolved threads and sharing with Linear.
import { REACTIONS, handlesIn, type Actor } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { DocketJobs } from '@/core/docket-jobs.ts';
import { Transaction } from '@/core/transaction.ts';
import { newId } from '@/core/utils/ids.ts';
import {
  BoardsAccessService,
  BoardsEditService,
  BoardsService,
  type AgentWho,
  type BoardForbidden,
  type BoardNotFound,
  type BoardRow,
  type PersonWho,
  type Who,
} from '@/features/boards/index.ts';
import {
  IssuesService,
  type IssueForbidden,
  type IssueNotFound,
  IssuesCompanionsService,
  type IssueRefused,
  type IssueRow,
} from '@/features/issues/index.ts';
import { PeopleService } from '@/features/people/index.ts';
import { CommentForbidden, CommentNotFound, CommentRefused } from './errors.ts';
import { CommentsMentionsService } from './mentions.service.ts';
import { CommentsNoticesService } from './notices.service.ts';
import { CommentsRepository } from './repository.ts';
import { CommentsRunsService } from './runs.service.ts';
import type { CommentAuthor } from './schema.ts';
import { authorKey } from './utils/author.ts';
import { MAX_ASKED, STEERABLE, grantRefusal, resolveHandle } from './utils/mentions.ts';
import { cleanBody, commentedDetail, isCommentId, linearPending, newComment, threadOf } from './utils/thread.ts';
import type { Asked, CommentOptions, CommentPatch, CommentRow, ReactionRow } from './utils/types.ts';

type Refusal =
  | CommentNotFound
  | CommentForbidden
  | CommentRefused
  | IssueNotFound
  | IssueForbidden
  | IssueRefused
  | BoardNotFound
  | BoardForbidden;

export class CommentsEditService extends Context.Service<
  CommentsEditService,
  {
    // Writes a comment as `who` (a reply when `parent`); a retried send (same `id`) finds the comment it made.
    readonly comment: (
      who: Who,
      ref: string,
      body: string,
      parent?: string,
      id?: string,
    ) => Effect.Effect<{ comment: CommentRow; asked: string[] }, Refusal>;
    readonly editComment: (who: Who, id: string, text: string) => Effect.Effect<IssueRow, Refusal>;
    readonly deleteComment: (who: Who, id: string) => Effect.Effect<IssueRow, Refusal>;
    // Resolves or opens again the thread `id` is in; it folds to one line on the issue, as in Linear, and a thread
    // Linear has follows there.
    readonly resolveThread: (
      who: Who,
      id: string,
      resolved: boolean,
    ) => Effect.Effect<{ row: CommentRow; issue: IssueRow }, Refusal>;
    // Toggles `who`'s reaction (on: sets it as given).
    readonly react: (who: Who, id: string, emoji: string, on?: boolean) => Effect.Effect<CommentRow, Refusal>;
    // The agent's owner sends its (or its companion's) comment to Linear, naming who wrote it.
    readonly shareComment: (who: PersonWho, id: string) => Effect.Effect<IssueRow, Refusal>;
    // Writes a comment into an issue's threads (one level of replies, like Linear's), as the issue's history and its
    // followers see it.
    readonly insertComment: (
      issue: IssueRow,
      author: CommentAuthor,
      text: string,
      parent: string,
      opts?: CommentOptions,
    ) => Effect.Effect<CommentRow, Refusal>;
    // A new comment on an issue someone follows: a reply notice for each follower who can still read it (not its
    // writer, nor anyone it already mentioned).
    readonly tellFollowers: (
      issue: IssueRow,
      board: BoardRow,
      row: CommentRow,
      skip: ReadonlySet<string>,
    ) => Effect.Effect<void, BoardNotFound>;
    // The thread a reply to `parent` goes in: its parent's thread (one level), on the same issue; '' for none.
    readonly rootOf: (issue: string, parent: string) => Effect.Effect<string, CommentRefused>;
    // any columns of a comment, as the Linear sync keeps them
    readonly patch: (id: string, patch: CommentPatch) => Effect.Effect<void>;
    readonly addReaction: (row: ReactionRow) => Effect.Effect<void>;
    readonly removeReaction: (comment: string, emoji: string, who: string) => Effect.Effect<void>;
  }
>()('agentlab/comments/CommentsEditService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const jobs = yield* DocketJobs;
    const people = yield* PeopleService;
    const companions = yield* IssuesCompanionsService;
    const runsAbove = yield* CommentsRunsService;
    const noticesAbove = yield* CommentsNoticesService;
    const mentionsAbove = yield* CommentsMentionsService;
    const tx = yield* Transaction;
    const repo = yield* CommentsRepository;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const boardsEdit = yield* BoardsEditService;
    const issues = yield* IssuesService;

    const refuse = (message: string) => new CommentRefused({ message });
    const agentWho = (agent: string) =>
      Effect.map(access.ownerOf(agent), (owner): AgentWho => ({ kind: 'agent', agent, owner: owner ?? '' }));
    const readerOf = (email: string): PersonWho => ({ kind: 'person', email, admin: false });
    const goesToLinear = (board: BoardRow, issue: IssueRow) =>
      board.linear.on && board.linear.comments && issue.linearId !== '';

    // A handle as the writer means it (see resolveHandle).
    const resolve = (writer: string, handle: string) =>
      Effect.gen(function* resolve() {
        const mine = yield* access.agentsOf(writer);
        const known = mine.length ? companions.companionsOf(mine) : [];
        const someone = yield* people.byHandle(handle);
        return resolveHandle(handle, { mine, companions: known, person: someone?.email });
      });

    const rootOf = (issue: string, parent: string) =>
      Effect.gen(function* rootOf() {
        if (!parent) return '';
        const up = yield* repo.byId(parent);
        if (!up || up.issue !== issue) return yield* refuse('No such thread.');
        return threadOf(up);
      });

    const insertComment = (
      issue: IssueRow,
      author: CommentAuthor,
      text: string,
      parent: string,
      opts: CommentOptions = {},
    ) =>
      Effect.gen(function* insertComment() {
        const body = cleanBody(text);
        if (!body) return yield* refuse('Write something first.');
        if (opts.id && (!isCommentId(opts.id) || (yield* repo.byId(opts.id)))) {
          return yield* refuse('That comment exists.');
        }
        return yield* tx.atomic(
          Effect.gen(function* write() {
            const root = yield* rootOf(issue.id, parent);
            const row = yield* repo.insert(
              newComment(
                issue.id,
                author,
                body,
                root,
                { id: opts.id ?? newId(), created: opts.created ?? now() },
                opts,
              ),
            );
            // a reply opens its resolved thread again
            if (row.parent) yield* repo.update(row.parent, { resolved: 0, resolvedBy: '' });
            yield* issues.log(issue.id, 'commented', authorKey(author), '', '', commentedDetail(author, body));
            yield* issues.save(issue.id, { updated: now() });
            if (author.kind === 'person') yield* issues.subscribe(issue.id, author.email);
            return row;
          }),
        );
      });

    const tellFollowers = (issue: IssueRow, board: BoardRow, row: CommentRow, skip: ReadonlySet<string>) =>
      Effect.gen(function* tellFollowers() {
        for (const email of yield* noticesAbove.followers(issue.id)) {
          if (skip.has(email) || (row.author.kind === 'person' && row.author.email === email)) continue;
          if (!(yield* access.canRead(readerOf(email), issue))) continue;
          yield* noticesAbove.tell({
            person: email,
            board,
            issue,
            kind: 'reply',
            by: authorKey(row.author),
            comment: row.id,
          });
        }
      });

    // people's words go to Linear; an agent's or a companion's stay on Docket until its owner shares them
    const pushComment = (board: BoardRow, issue: IssueRow, row: CommentRow) =>
      Effect.gen(function* pushComment() {
        const goes = row.author.kind === 'person' || row.shared;
        if (!goes || !goesToLinear(board, issue)) return;
        yield* Effect.orDie(jobs.linearPush(board.id, issue.id));
      });

    // The agent's owner's plain comment on an issue whose run has a chat at work reaches that chat, like a message in it.
    const steer = (email: string, issue: IssueRow, row: CommentRow) =>
      Effect.gen(function* steer() {
        const run = yield* runsAbove.runOf(issue);
        if (!run || !STEERABLE.has(run.stage) || (yield* access.ownerOf(run.agent)) !== email) return;
        const by = `person:${email}`;
        const request = yield* runsAbove.steer(run.id, by, row.id);
        yield* Effect.orDie(
          jobs.dispatch({
            call: 'steer',
            request,
            agent: run.agent,
            issue: issue.id,
            comment: row.id,
            input: { runId: run.id, text: row.body, by },
          }),
        );
      });

    const commentFor = (who: Who, id: string) =>
      Effect.gen(function* commentFor() {
        const row = yield* repo.byId(id);
        if (!row || row.deleted) return yield* new CommentNotFound({ message: 'No such comment.' });
        const { issue, board } = yield* issues.issueFor(who, row.issue, 'read');
        return { row, issue, board };
      });

    const mine = (who: Who, row: CommentRow) => authorKey(row.author) === access.whoKey(who);

    return {
      comment: (who, ref, body, parent, id) =>
        Effect.gen(function* comment() {
          const { issue, board } = yield* issues.issueFor(who, ref, 'read');
          const author: Actor = access.actorOf(who);
          // a retried send: the comment it already made, nothing told twice
          const sent = id ? yield* repo.byId(id) : undefined;
          if (sent && sent.issue === issue.id && authorKey(sent.author) === authorKey(author)) {
            return { comment: sent, asked: [] };
          }
          const asked: Asked[] = [];
          const mentioned: string[] = [];
          for (const handle of handlesIn(body)) {
            if (who.kind === 'person') {
              const found = yield* resolve(who.email, handle);
              if (found.asked && asked.length < MAX_ASKED) asked.push(found.asked);
              if (found.person) mentioned.push(found.person);
            } else {
              const someone = yield* people.byHandle(handle);
              if (someone) mentioned.push(someone.email);
            }
          }
          for (const a of asked) {
            if (yield* access.issueLevel(yield* agentWho(a.agent), issue, board)) continue;
            // the writer's own agent: they give it as much as their role allows, in one tap
            const role = who.kind === 'person' ? yield* boards.roleOn(board, who.email) : undefined;
            return yield* new CommentRefused(grantRefusal(a, board, role));
          }
          const row = yield* insertComment(issue, author, body, parent ?? '', { id });
          const root = row.parent || row.id;
          const told = new Set<string>();
          for (const email of new Set(mentioned)) {
            if (who.kind === 'person' && email === who.email) continue;
            if (yield* access.canRead(readerOf(email), issue)) {
              yield* issues.subscribe(issue.id, email);
              yield* noticesAbove.tell({ person: email, board, issue, kind: 'mention', by: author, comment: row.id });
              told.add(email);
            } else if (who.kind === 'person' && board.kind === 'team' && !(yield* boards.roleOn(board, email))) {
              yield* boardsEdit.invite(board, email, who.email);
            }
          }
          if (who.kind === 'person') {
            if (!asked.length && row.parent) {
              const last = yield* mentionsAbove.lastAsked(issue.id, root, who.email);
              if (last && (yield* access.issueLevel(yield* agentWho(last.agent), issue, board))) {
                asked.push({ agent: last.agent, companion: last.companion, name: last.companion || last.agent });
              }
            }
            for (const a of asked) {
              yield* mentionsAbove.ask({
                issue,
                board,
                comment: row,
                root,
                agent: a.agent,
                companion: a.companion,
                by: who.email,
              });
            }
            if (!asked.length) yield* steer(who.email, issue, row);
          }
          yield* tellFollowers(issue, board, row, told);
          yield* pushComment(board, issue, row);
          return { comment: row, asked: asked.map((a) => a.name) };
        }),
      editComment: (who, id, text) =>
        Effect.gen(function* editComment() {
          const { row, issue, board } = yield* commentFor(who, id);
          if (!mine(who, row)) return yield* new CommentForbidden({ message: 'You can edit only your own comments.' });
          const body = cleanBody(text);
          if (!body) return yield* refuse('Write something first, or delete it.');
          if (body !== row.body) {
            yield* repo.update(id, { body, edited: now(), mentions: handlesIn(body), ...linearPending(row, 'update') });
            yield* pushComment(board, issue, row);
          }
          return issue;
        }),
      deleteComment: (who, id) =>
        Effect.gen(function* deleteComment() {
          const { row, issue, board } = yield* commentFor(who, id);
          if (!mine(who, row)) {
            return yield* new CommentForbidden({ message: 'You can delete only your own comments.' });
          }
          yield* repo.update(id, { deleted: true, body: '', ...linearPending(row, 'delete') });
          yield* issues.log(issue.id, 'comment_deleted', access.whoKey(who));
          yield* pushComment(board, issue, row);
          return issue;
        }),
      resolveThread: (who, id, resolved) =>
        Effect.gen(function* resolveThread() {
          const { row, issue, board } = yield* commentFor(who, id);
          const root = row.parent ? yield* repo.byId(row.parent) : row;
          if (!root) return yield* new CommentNotFound({ message: 'No such thread.' });
          if (resolved !== root.resolved > 0) {
            yield* repo.update(
              root.id,
              resolved ? { resolved: now(), resolvedBy: access.whoKey(who) } : { resolved: 0, resolvedBy: '' },
            );
            if (root.linearId && goesToLinear(board, issue)) {
              yield* Effect.orDie(jobs.linearPush(board.id, issue.id));
            }
          }
          return { row: root, issue };
        }),
      react: (who, id, emoji, on) =>
        Effect.gen(function* react() {
          const known = (REACTIONS as readonly string[]).includes(emoji);
          const notOne = () => refuse(`An emoji is one of ${REACTIONS.join(' ')}.`);
          if (!known && who.kind === 'agent') return yield* notOne();
          const { row } = yield* commentFor(who, id);
          // a person may also join a reaction Linear brought in
          if (!known && !(yield* repo.hasEmoji(id, emoji))) return yield* notOne();
          const key = access.whoKey(who);
          const has = (yield* repo.reactionOf(id, emoji, key)) !== undefined;
          const want = on ?? !has;
          if (want && !has) yield* repo.addReaction({ comment: id, emoji, who: key, name: yield* issues.nameOf(key) });
          if (!want && has) yield* repo.removeReaction(id, emoji, key);
          return row;
        }),
      shareComment: (who, id) =>
        Effect.gen(function* shareComment() {
          const { row, issue, board } = yield* commentFor(who, id);
          if (row.author.kind !== 'agent' || (yield* access.ownerOf(row.author.agent)) !== who.email) {
            return yield* new CommentForbidden({ message: 'Only the agent’s owner shares its comments.' });
          }
          if (!goesToLinear(board, issue)) return yield* refuse('This issue’s comments don’t go to Linear.');
          if (row.shared) return yield* refuse('It is already in Linear.');
          yield* repo.update(id, { shared: true });
          yield* issues.log(issue.id, 'shared', access.whoKey(who), '', '', row.body.slice(0, 200));
          yield* pushComment(board, issue, { ...row, shared: true });
          return issue;
        }),
      insertComment,
      tellFollowers,
      rootOf,
      patch: repo.update,
      addReaction: repo.addReaction,
      removeReaction: repo.removeReaction,
    } satisfies CommentsEditService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(CommentsRepository.layer));
}
