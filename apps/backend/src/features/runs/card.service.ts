// The card pipeline as Docket drives it: when a run starts (an issue assigned to an agent comes into a Ready status on a
// board with the pipeline on, the agent has room, its owner OKs it where the pipeline asks, no open issue blocks it),
// what follows a new assignee, and when a run stops. Each is a request to the agent; the run itself lives there.
import { canMove, ROLE_OF_STAGE, RUNNING, type MoveCause, type StatusRole } from '@agentlab/core/docket-model';
import { and, eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { DocketJobs } from '@/core/docket-jobs.ts';
import { newId } from '@/core/utils/ids.ts';
import { isRunning } from '@/core/utils/docket-runs.ts';
import { BoardsAccessService, BoardsService, whoKey, type BoardRow, type Who } from '@/features/boards/index.ts';
import { issues as issueTable, IssuesService, type IssueRow } from '@/features/issues/index.ts';
import { RunsApprovalService } from './approval.service.ts';
import { RunsBlockersService } from './blockers.service.ts';
import { RunsCurrentService } from './current.service.ts';
import { RunRefused, type CardFailure } from './errors.ts';
import { RunsFollowService } from './follow.service.ts';
import { RunsNoticesService } from './notices.service.ts';
import { RunsRequestsService } from './requests.service.ts';
import { unapprovedBy } from './utils/approval.ts';
import { byUrgency, keyAgent, queuedRun, repoOf, whoOf } from './utils/pickup.ts';
import { causeOf } from './utils/requests.ts';
import type { RunRow } from './utils/rows.ts';
import type { RequestRow } from './view.repository.ts';
import type { RequestPayload } from './view.schema.ts';
import { RunsViewService } from './view.service.ts';

type Done = Effect.Effect<void, CardFailure>;

export interface RunsCardApi {
  // an issue that waited on blockers: once none is open, it goes on as if just readied
  readonly unblocked: (issueId: string) => Done;
  // `blocker` closed, was archived or stopped blocking: the issues it blocked may go on
  readonly released: (blocker: string) => Done;
  // starts the issue's run on its agent now: a new run with the issue in Working, or (`again`) its over run asked to go
  // on in its own row, and the call to the agent (a job, retried until the agent has it)
  readonly startRun: (
    issue: IssueRow,
    board: BoardRow,
    by: string,
    again?: RunRow,
  ) => Effect.Effect<RunRow, CardFailure>;
  // a queued run that is stuck, started again by its owner: the agent is called again, and puts back its lost step or
  // looks at once whether what held it still does
  readonly restartQueued: (issue: IssueRow, board: BoardRow, run: RunRow, by: string) => Effect.Effect<void>;
  // an issue assigned to an agent is in a Ready status: it starts, or waits for a free slot or for its owner's Start
  readonly readied: (issue: IssueRow, board: BoardRow, by: Who) => Done;
  // the board's auto pickup: Ready issues that are unassigned or its agent's owner's go to the default agent
  readonly pickUp: (boardId: string) => Done;
  // how many of its agent's issues start before this one, which waits for a free slot
  readonly slotsAhead: (issue: IssueRow) => Effect.Effect<number>;
  // a run of `agent` on `board` ended: the next issue waiting for a slot starts (urgent first, then by its place)
  readonly nextWaiting: (agent: string, board: BoardRow) => Done;
  // the run is stopping at once and the agent is asked, by a job retried while its link is down
  readonly stopRun: (
    issue: IssueRow,
    by: string,
    why: string,
    cause?: RequestRow['cause'],
  ) => Effect.Effect<boolean, CardFailure>;
  // the run's agent's owner is asked whether to stop it (the card offers Stop or Keep) and told
  readonly askStop: (run: RunRow, issue: IssueRow, board: BoardRow, text: string, by: Who) => Effect.Effect<void>;
  // what follows a new assignee
  readonly assigned: (before: IssueRow, after: IssueRow, board: BoardRow, by: Who, cause?: MoveCause) => Done;
  readonly archived: (issue: IssueRow, by: Who) => Done;
  // what follows a person's or an agent's move of an issue
  readonly moved: (issue: IssueRow, board: BoardRow, role: StatusRole | null, by: Who, cause?: MoveCause) => Done;
}

export class RunsCardService extends Context.Service<RunsCardService, RunsCardApi>()('agentlab/runs/RunsCardService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const jobs = yield* DocketJobs;
    const views = yield* RunsViewService;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const issues = yield* IssuesService;
    const current = yield* RunsCurrentService;
    const blockers = yield* RunsBlockersService;
    const approval = yield* RunsApprovalService;
    const following = yield* RunsFollowService;
    const requests = yield* RunsRequestsService;
    const notices = yield* RunsNoticesService;

    const activeRuns = (agent: string, board: string) => {
      const ids = new Set(views.issuesOn(board));
      return views.ofAgents([agent], RUNNING).filter((r) => ids.has(r.issue));
    };

    // the agent's issues on the board that wait for a free slot (wip), in the order they start
    const inLine = (agent: string, board: string) =>
      Effect.map(
        issues.where(
          and(
            eq(issueTable.assigneeAgent, agent),
            eq(issueTable.board, board),
            eq(issueTable.archived, false),
            eq(issueTable.startState, 'wip'),
          ),
        ),
        (rows) => rows.toSorted(byUrgency),
      );

    // the open issues that block it, in a refusal's words
    const refuseBlocked = (list: string[]) =>
      new RunRefused({ message: `Waiting on ${list.join(', ')}: it starts when they close.` });

    const whoOfKey = (key: string) => Effect.map(access.ownerOf(keyAgent(key)), (owner) => whoOf(key, owner ?? ''));

    // the call that has the agent start (or, for a run it has queued, look again at) the issue's run, or go back to the
    // chat and plan an over run left (`resume`: it fails the run when it has none)
    const callStart = (issue: IssueRow, board: BoardRow, run: RunRow, request: RequestRow, resume = false) =>
      Effect.gen(function* callStart() {
        if (issue.assignee?.kind !== 'agent') return;
        const repo = repoOf(yield* boards.projects(board.id), issue, board); // none: the agent picks one of its workspace's
        yield* Effect.orDie(
          jobs.dispatch({
            call: 'startRun',
            request: request.id,
            agent: run.agent,
            issue: issue.id,
            input: {
              runId: run.id,
              issue: yield* issues.brief(issue, board),
              ...(issue.assignee.companion ? { companion: issue.assignee.companion } : {}),
              hints: views.hints(issue.id),
              settings: {
                ...(repo ? { repo } : {}),
                plans: board.pipeline.plans,
                merge: board.pipeline.merge,
                rounds: board.pipeline.rounds,
              },
              resume,
              // runs of before a run went on in its own row: an agent that finds the chat in one of them goes back to it
              earlier: views
                .idsOf(issue.id, 201)
                .filter((id) => id !== run.id)
                .slice(0, 200),
            },
          }),
        );
      });

    const startRun: RunsCardApi['startRun'] = (issue, board, by, again) =>
      Effect.gen(function* startRun() {
        if (issue.assignee?.kind !== 'agent') return yield* new RunRefused({ message: 'Assign it to an agent first.' });
        if (isRunning(yield* current.runOf(issue))) return yield* new RunRefused({ message: 'It is already running.' });
        if (yield* blockers.closed(issue)) {
          return yield* new RunRefused({ message: 'It is closed: agents only start open issues.' });
        }
        const waiting = yield* blockers.waitingOn(issue.id);
        if (waiting.length) return yield* refuseBlocked(waiting);
        const at = now();
        const attempt = again ? again.attempt + 1 : views.countOf(issue.id) + 1;
        const run: RunRow = again
          ? { ...again, attempt }
          : queuedRun(newId(), issue, issue.assignee.agent, attempt, at);
        if (again) views.save(run.id, { attempt });
        else views.create(run);
        const request = views.ask({ run: run.id, kind: again ? 'resume' : 'start', cause: causeOf(by), by });
        yield* issues.save(issue.id, { start: null });
        yield* issues.log(
          issue.id,
          'stage',
          by,
          '',
          'queued',
          again ? `attempt ${attempt}, resumed` : `attempt ${attempt}`,
        );
        yield* following.follow(issue, board, 'queued', by);
        yield* callStart(issue, board, run, request, again !== undefined);
        return views.run(run.id) ?? run;
      });

    const stopRun: RunsCardApi['stopRun'] = (issue, by, why, cause = causeOf(by)) =>
      Effect.gen(function* stopRun() {
        const run = yield* current.runOf(issue);
        if (!isRunning(run) || !canMove(run.stage, 'stopping')) return false;
        const payload: RequestPayload = { text: why };
        views.save(run.id, { mergeAt: 0 });
        const request = views.ask({ run: run.id, kind: 'stop', cause, by, payload });
        yield* Effect.orDie(jobs.undoMerge(run.id));
        yield* issues.log(issue.id, 'stage', by, run.stage, 'stopping', why);
        yield* Effect.orDie(
          jobs.dispatch({
            call: 'stopRun',
            request: request.id,
            agent: run.agent,
            issue: issue.id,
            input: { runId: run.id, by },
          }),
        );
        yield* nextWaiting(run.agent, yield* boards.get(issue.board));
        yield* pickUp(issue.board);
        return true;
      });

    const nextWaiting: RunsCardApi['nextWaiting'] = (agent, board) =>
      Effect.gen(function* nextWaiting() {
        if (activeRuns(agent, board.id).length >= board.pipeline.wip) return;
        const owner = (yield* access.ownerOf(agent)) ?? '';
        for (const next of yield* inLine(agent, board.id)) {
          const waiting = yield* blockers.waitingOn(next.id);
          if (waiting.length) {
            yield* issues.save(next.id, {
              start: {
                ...(next.start ?? { by: 'pipeline', at: now() }),
                state: 'blocked',
                why: `Waiting on ${waiting.join(', ')}`,
              },
            });
            continue;
          }
          // its text changed while it waited (someone else's edit): its owner OKs it first
          const about = unapprovedBy(next, owner);
          if (about) {
            yield* approval.askStart(next, board, owner, next.start?.by ?? 'pipeline', about);
            continue;
          }
          yield* startRun(next, board, next.start?.by ?? 'pipeline');
          return;
        }
      });

    const readied: RunsCardApi['readied'] = (issue, board, by) =>
      Effect.gen(function* readied() {
        if (!board.pipeline.on || issue.assignee?.kind !== 'agent' || isRunning(yield* current.runOf(issue))) return;
        const agent = issue.assignee.agent;
        const owner = yield* access.ownerOf(agent);
        if (!owner) return;
        const byOwner = (by.kind === 'person' && by.email === owner) || (by.kind === 'agent' && by.agent === agent);
        const at = now();
        const waiting = yield* blockers.waitingOn(issue.id);
        if (waiting.length) {
          yield* issues.save(issue.id, {
            start: { state: 'blocked', by: whoKey(by), at, why: `Waiting on ${waiting.join(', ')}` },
          });
          yield* issues.log(issue.id, 'waiting', 'pipeline', '', waiting.join(', '), 'blocked by open issues');
          return;
        }
        let about = byOwner ? unapprovedBy(issue, owner) : ({ reason: 'readied', who: whoKey(by) } as const);
        if (!about && board.pipeline.start === 'ask') about = { reason: 'board', who: '' };
        if (about) {
          yield* approval.askStart(issue, board, owner, whoKey(by), about);
          return;
        }
        if (activeRuns(agent, board.id).length >= board.pipeline.wip) {
          yield* issues.save(issue.id, {
            start: { state: 'wip', by: `agent:${agent}`, at, why: 'It starts when a run of its agent ends.' },
          });
          return;
        }
        yield* startRun(issue, board, `person:${owner}`);
      });

    const unblocked: RunsCardApi['unblocked'] = (issueId) =>
      Effect.gen(function* unblocked() {
        const issue = yield* issues.byId(issueId);
        if (issue?.start?.state !== 'blocked' || (yield* blockers.waitingOn(issue.id)).length) return;
        const by = issue.start.by;
        yield* issues.save(issue.id, { start: null });
        yield* issues.log(issue.id, 'unblocked', 'pipeline');
        yield* readied(yield* issues.get(issue.id), yield* boards.get(issue.board), yield* whoOfKey(by));
        yield* pickUp(issue.board);
      });

    const released: RunsCardApi['released'] = (blocker) =>
      Effect.gen(function* released() {
        const blocked = views.blocking(blocker);
        for (const to of blocked) if (to) yield* unblocked(to);
        const board = views.boardOf(blocker);
        if (blocked.length && board) yield* pickUp(board);
      });

    const askStop: RunsCardApi['askStop'] = (run, issue, board, text, by) =>
      Effect.gen(function* askStop() {
        if (yield* requests.waitingStop(run.id)) return;
        views.ask({
          run: run.id,
          kind: 'stop',
          cause: 'unassigned',
          by: whoKey(by),
          payload: { waitsOwner: true, askText: text },
        });
        const owner = yield* access.ownerOf(run.agent);
        if (owner) yield* notices.addNotice({ person: owner, board, issue, kind: 'ask', by });
      });

    const assigned: RunsCardApi['assigned'] = (before, after, board, by, cause) =>
      Effect.gen(function* assigned() {
        const run = yield* current.runOf(before);
        const key = whoKey(by);
        const waiting = run ? yield* requests.waitingStop(run.id) : undefined;
        if (isRunning(run) && !(after.assignee?.kind === 'agent' && after.assignee.agent === run.agent)) {
          const owner = yield* access.ownerOf(run.agent);
          if (cause !== 'linear' && by.kind === 'person' && by.email === owner) {
            yield* stopRun(before, key, 'taken off the agent', 'unassigned');
          } else {
            const where = cause === 'linear' ? ' in Linear' : '';
            const text = `It was taken off the agent${where} while it works on it. Stop the run?`;
            yield* askStop(run, after, board, text, by);
          }
        } else if (waiting) {
          views.move(waiting.id, { type: 'refused', why: 'given back to the agent' });
        }
        if (before.start && after.assignee?.kind !== 'agent') yield* issues.save(after.id, { start: null });
        const to = after.assignee;
        if (to?.kind === 'person')
          yield* notices.addNotice({ person: to.email, board, issue: after, kind: 'assigned', by });
        if (to?.kind === 'agent') {
          const owner = yield* access.ownerOf(to.agent);
          if (owner) yield* notices.addNotice({ person: owner, board, issue: after, kind: 'assigned', by });
          const status = yield* boards.status(board.id, after.status);
          if (status?.role === 'ready') yield* readied(yield* issues.get(after.id), board, by);
        }
      });

    const pickUp: RunsCardApi['pickUp'] = (boardId) =>
      Effect.gen(function* pickUp() {
        const board = yield* boards.get(boardId);
        const agent = board.pipeline.agent ?? '';
        const owner = yield* access.ownerOf(agent);
        if (!board.pipeline.on || !board.pipeline.autoPickup || !owner) return;
        const ready = new Set((yield* boards.statuses(board.id)).filter((s) => s.role === 'ready').map((s) => s.id));
        const live = yield* issues.live(board.id);
        const mine = (i: IssueRow) => i.assignee?.kind === 'agent' && i.assignee.agent === agent;
        let busy = activeRuns(agent, board.id).length + live.filter((i) => mine(i) && i.start).length;
        // Another person's (Linear's too), a blocked, a waiting or a closed one is never taken
        const takeable = (i: IssueRow) =>
          Effect.gen(function* takeable() {
            if (!ready.has(i.status) || i.start || i.linearAssignee) return false;
            if (!(i.assignee === null || (i.assignee.kind === 'person' && i.assignee.email === owner))) return false;
            if (yield* blockers.closed(i)) return false;
            if (isRunning(yield* current.runOf(i))) return false;
            if ((yield* blockers.waitingOn(i.id)).length) return false;
            return !views.pickedSince(i.id, i.entered);
          });
        const free = (yield* Effect.filter(live, takeable)).toSorted(byUrgency);
        const by: Who = { kind: 'agent', agent, owner };
        for (const issue of free) {
          if (busy >= board.pipeline.wip) return;
          busy++;
          yield* issues.save(issue.id, { assignee: { kind: 'agent', agent }, updated: now() });
          yield* issues.log(issue.id, 'picked', `agent:${agent}`, '', agent, `Picked up by ${agent} from Ready`);
          if (issue.linearId) yield* issues.pushLinear(board, issue);
          yield* assigned(issue, yield* issues.get(issue.id), board, by);
        }
      });

    const moved: RunsCardApi['moved'] = (issue, board, role, by, cause) =>
      Effect.gen(function* moved() {
        const was = yield* current.runOf(issue);
        const key = whoKey(by);
        if (isRunning(was) && ROLE_OF_STAGE[was.stage] !== role) {
          const to = (yield* boards.status(board.id, issue.status))?.name ?? 'another status';
          // a move made in Linear never stops a run: its owner is asked, Stop or Keep, and only a person's move asks
          if (cause !== 'linear') yield* stopRun(issue, key, `moved to ${to}`);
          else if (by.kind === 'person') {
            const text = `It was moved to ${to} in Linear while it works on it. Stop the run?`;
            yield* askStop(was, issue, board, text, by);
          }
        }
        if (issue.start && role !== 'ready') yield* issues.save(issue.id, { start: null });
        if (role === 'ready') yield* readied(yield* issues.get(issue.id), board, by);
        if (role === 'ready') yield* pickUp(board.id);
        if (yield* blockers.closed(issue)) yield* released(issue.id);
      });

    return {
      unblocked,
      released,
      startRun,
      restartQueued: (issue, board, run, by) =>
        Effect.gen(function* restartQueued() {
          const request = views.ask({ run: run.id, kind: 'start', cause: causeOf(by), by });
          yield* issues.log(issue.id, 'stage', by, 'queued', 'queued', 'tried again');
          yield* callStart(issue, board, run, request);
        }),
      readied,
      pickUp,
      slotsAhead: (issue) =>
        Effect.gen(function* slotsAhead() {
          if (issue.assignee?.kind !== 'agent') return 0;
          const line = yield* inLine(issue.assignee.agent, issue.board);
          return Math.max(
            0,
            line.findIndex((i) => i.id === issue.id),
          );
        }),
      nextWaiting,
      stopRun,
      askStop,
      assigned,
      archived: (issue, by) =>
        Effect.gen(function* archived() {
          yield* stopRun(issue, whoKey(by), 'archived', 'archived');
          if (issue.start) yield* issues.save(issue.id, { start: null });
          yield* released(issue.id);
        }),
      moved,
    } satisfies RunsCardService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        RunsViewService.layer,
        RunsCurrentService.layer,
        RunsBlockersService.layer,
        RunsApprovalService.layer,
        RunsFollowService.layer,
        RunsRequestsService.layer,
      ),
    ),
  );
}
