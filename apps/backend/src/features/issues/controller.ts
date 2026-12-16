// Issue routes (contracts' `docket`): read, made, edited, moved, related, linked, archived and followed.
import { docket } from '@agentlab/core/docket';
import { plural } from '@agentlab/core/text-rules';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Answer } from '@/core/answer.ts';
import { Runner } from '@/core/runner.ts';
import type { PersonWho } from '@/features/boards/index.ts';
import { IssuesEditService } from './edit.service.ts';
import { IssuesReadService } from './read.service.ts';
import type { IssueRow } from './utils/types.ts';

const REFUSED = {
  IssueNotFound: 404,
  IssueForbidden: 403,
  IssueRefused: 400,
  BoardNotFound: 404,
  BoardForbidden: 403,
  StatusMissing: 500,
} as const;

export class IssuesController extends Context.Service<
  IssuesController,
  { readonly routes: (app: FastifyInstance, viewer: (req: FastifyRequest) => PersonWho) => void }
>()('agentlab/issues/IssuesController') {
  static readonly make = Effect.gen(function* make() {
    const edit = yield* IssuesEditService;
    const reads = yield* IssuesReadService;
    const answer = yield* Answer;
    const run = yield* Runner;
    // a change's answer: its message and the issue it touched, as the person sees it now
    const acted = <E>(who: PersonWho, message: string, change: Effect.Effect<IssueRow, E>) =>
      Effect.flatMap(change, (issue) => reads.acted(who, message, issue));
    return {
      routes: (app, viewer) => {
        serve(app, docket.issue, (i, req) => {
          const who = viewer(req);
          return run.promise(answer.answeredWith('docket.issues.read', reads.issue(who, i.ref), REFUSED));
        });
        serve(app, docket.search, (i, req) => {
          const who = viewer(req);
          return run.promise(answer.answeredWith('docket.issues.search', reads.search(who, i.board, i.q), REFUSED));
        });
        serve(app, docket.createIssue, (i, req) => {
          const who = viewer(req);
          const work = Effect.flatMap(edit.createOnBoard(who, i.board, i), ({ board, issue }) =>
            reads.acted(who, `Made ${board.key}-${issue.number}.`, issue),
          );
          return run.promise(answer.answeredWith('docket.issues.create', work, REFUSED));
        });
        serve(app, docket.editIssue, (i, req) => {
          const who = viewer(req);
          return run.promise(
            answer.answeredWith('docket.issues.edit', acted(who, 'Saved.', edit.editIssue(who, i.issue, i)), REFUSED),
          );
        });
        serve(app, docket.moveIssue, (i, req) => {
          const who = viewer(req);
          const work = acted(who, 'Moved.', edit.moveIssue(who, i.issue, i.status, i.before));
          return run.promise(answer.answeredWith('docket.issues.move', work, REFUSED));
        });
        serve(app, docket.moveIssues, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.moveIssues(who, i.issues, i.board), (results) => {
            const n = results.filter((r) => r.moved).length;
            const left = results.length - n;
            return {
              message: `Moved ${plural(n, 'issue')}${left ? `; ${left} stayed` : ''}.`,
              results,
            };
          });
          return run.promise(answer.answeredWith('docket.issues.move-many', work, REFUSED));
        });
        serve(app, docket.bulk, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.bulk(who, i.issues, i.values), (out) => ({
            message: `Changed ${plural(out.length, 'issue')}.`,
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.issues.bulk', work, REFUSED));
        });
        serve(app, docket.relate, (i, req) => {
          const who = viewer(req);
          const work = acted(who, 'Related.', edit.relate(who, i.issue, i.type, i.to));
          return run.promise(answer.answeredWith('docket.issues.relate', work, REFUSED));
        });
        serve(app, docket.unrelate, (i, req) => {
          const who = viewer(req);
          const work = acted(who, 'Removed.', edit.unrelate(who, i.issue, i.relation));
          return run.promise(answer.answeredWith('docket.issues.unrelate', work, REFUSED));
        });
        serve(app, docket.addLink, (i, req) => {
          const who = viewer(req);
          const work = acted(who, 'Linked.', edit.addLink(who, i.issue, i.url, i.title));
          return run.promise(answer.answeredWith('docket.issues.add-link', work, REFUSED));
        });
        serve(app, docket.removeLink, (i, req) => {
          const who = viewer(req);
          const work = acted(who, 'Removed.', edit.removeLink(who, i.issue, i.link));
          return run.promise(answer.answeredWith('docket.issues.remove-link', work, REFUSED));
        });
        serve(app, docket.archiveIssue, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.archiveIssue(who, i.issue), () => ({ message: 'Archived.', issue: null }));
          return run.promise(answer.answeredWith('docket.issues.archive', work, REFUSED));
        });
        serve(app, docket.unarchiveIssue, (i, req) => {
          const who = viewer(req);
          const work = acted(who, 'Back on the board.', edit.unarchiveIssue(who, i.issue));
          return run.promise(answer.answeredWith('docket.issues.unarchive', work, REFUSED));
        });
        serve(app, docket.archived, (i, req) => {
          const who = viewer(req);
          return run.promise(answer.answeredWith('docket.issues.archived', reads.archived(who, i.board), REFUSED));
        });
        serve(app, docket.subscribe, (i, req) => {
          const who = viewer(req);
          const work = acted(
            who,
            i.on ? 'You follow it.' : 'You no longer follow it.',
            edit.setSubscribed(who, i.issue, i.on),
          );
          return run.promise(answer.answeredWith('docket.issues.subscribe', work, REFUSED));
        });
      },
    } satisfies IssuesController['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(IssuesEditService.layer),
    Layer.provide(IssuesReadService.layer),
    Layer.provide(Answer.layer),
  );
}
