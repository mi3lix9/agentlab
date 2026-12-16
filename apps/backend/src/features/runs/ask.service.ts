// What the agent's owner does with a run: Start, Resume, Stop, an answer to what it asks and Undo of a merge. Each is a
// request to the agent; nothing here writes what the agent reports.
import { RESUME_WORDS, stuckQueued, UNDO_MS, type Ask, type Resumable } from '@agentlab/core/docket-model';
import { oneLine } from '@agentlab/core/text-rules';
import { inArray } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { DocketJobs } from '@/core/docket-jobs.ts';
import { isRunning, resumeOf } from '@/core/utils/docket-runs.ts';
import { BoardsAccessService, BoardsService, type BoardRow, type PersonWho } from '@/features/boards/index.ts';
import { identifier, issues as issueTable, IssuesService, type IssueRow } from '@/features/issues/index.ts';
import { RunsApprovalService } from './approval.service.ts';
import { RunsBlockersService } from './blockers.service.ts';
import { RunsCardService } from './card.service.ts';
import { RunsCurrentService } from './current.service.ts';
import { RunForbidden, RunRefused, type CardFailure } from './errors.ts';
import { RunsRequestsService } from './requests.service.ts';
import { causeOf } from './utils/requests.ts';
import type { RunRow } from './utils/rows.ts';
import { RunsViewService } from './view.service.ts';

export interface ResumeRow {
  issue: string;
  board: string;
  title: string;
  stage: 'failed' | 'stopped';
  kind: Exclude<Resumable, ''>;
  agent: string;
  at: number;
}

type Told = Effect.Effect<string, CardFailure | RunForbidden>;

export class RunsAskService extends Context.Service<
  RunsAskService,
  {
    // the agent owner's Start: now, whatever the board's start setting says
    readonly start: (who: PersonWho, issue: IssueRow, board: BoardRow) => Told;
    // the agent owner's Resume: the run goes on in its own row, back to the chat and plan it left
    readonly resume: (who: PersonWho, issue: IssueRow, board: BoardRow) => Told;
    // the agent owner leaves a failed or stopped run as it is: Needs you stops listing it, and Resume goes
    readonly dismissResume: (who: PersonWho, issue: IssueRow) => Effect.Effect<string, RunRefused | RunForbidden>;
    // the issues of these agents whose run can be resumed, for their owner's Needs you
    readonly resumesOf: (agents: string[]) => Effect.Effect<ResumeRow[]>;
    readonly stop: (who: PersonWho, issue: IssueRow) => Told;
    // the agent owner's answer to what the issue waits on: a start, or its run's ask
    readonly decide: (who: PersonWho, issue: IssueRow, board: BoardRow, yes: boolean, text: string) => Told;
    readonly undo: (who: PersonWho, issue: IssueRow) => Effect.Effect<string, RunRefused | RunForbidden>;
    // the merge-ok job: the Undo window passed, so the yes goes to the agent
    readonly mergeOkRan: (runId: string, by: string) => Effect.Effect<void>;
  }
>()('agentlab/runs/RunsAskService') {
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
    const card = yield* RunsCardService;
    const requests = yield* RunsRequestsService;

    const mustOwn = (who: PersonWho, agent: string) =>
      Effect.gen(function* mustOwn() {
        const owner = yield* access.ownerOf(agent);
        if (owner !== who.email) {
          return yield* new RunForbidden({ message: `Only ${owner ?? 'its owner'} decides for ${agent}.` });
        }
      });

    // the agent's owner's answer on its way to the agent: a request, shown over the ask until a report shows it taken
    const sendDecide = (run: RunRow, ask: Ask, yes: boolean, by: string, text = '') =>
      Effect.gen(function* sendDecide() {
        const stored = views.reported(run.id);
        const request = views.ask({
          run: run.id,
          kind: 'decide',
          cause: causeOf(by),
          by,
          payload: { ask, yes, askText: stored?.ask?.text ?? '', ...(text ? { text } : {}) },
        });
        yield* Effect.orDie(
          jobs.dispatch({
            call: 'decide',
            request: request.id,
            agent: run.agent,
            issue: run.issue,
            input: { runId: run.id, ask, yes, by, ...(text ? { text } : {}) },
          }),
        );
      });

    const pipelineOn = (board: BoardRow) =>
      board.pipeline.on ? Effect.void : Effect.fail(new RunRefused({ message: 'The pipeline is off on this board.' }));

    return {
      start: (who, issue, board) =>
        Effect.gen(function* start() {
          if (issue.assignee?.kind !== 'agent')
            return yield* new RunRefused({ message: 'Assign it to an agent first.' });
          yield* mustOwn(who, issue.assignee.agent);
          yield* pipelineOn(board);
          const run = yield* current.runOf(issue);
          const by = `person:${who.email}`;
          if (run && stuckQueued(run, now())) {
            yield* card.restartQueued(issue, board, run, by);
            return 'Tried again: its agent looks at it now.';
          }
          yield* card.startRun(issue, board, by);
          yield* approval.approve(issue, who.email);
          return 'Started: it plans first.';
        }),
      resume: (who, issue, board) =>
        Effect.gen(function* resume() {
          const run = yield* current.runOf(issue);
          const to = resumeOf(run);
          if (!run || !to) return yield* new RunRefused({ message: 'Nothing to resume here: Start it instead.' });
          yield* mustOwn(who, run.agent);
          yield* pipelineOn(board);
          yield* card.startRun(issue, board, `person:${who.email}`, run);
          yield* approval.approve(issue, who.email);
          return `Resumed: ${RESUME_WORDS[to]}, in the chat that holds its plan.`;
        }),
      dismissResume: (who, issue) =>
        Effect.gen(function* dismissResume() {
          const run = yield* current.runOf(issue);
          if (!run || !resumeOf(run)) return yield* new RunRefused({ message: 'Nothing to dismiss here.' });
          yield* mustOwn(who, run.agent);
          views.save(run.id, { dismissed: true });
          yield* issues.log(issue.id, 'decided', `person:${who.email}`, '', '', 'resume: dismissed');
          return 'Dismissed: it stays as it is.';
        }),
      resumesOf: (agents) =>
        Effect.gen(function* resumesOf() {
          const out: ResumeRow[] = [];
          const over = views.ofAgents(agents, ['failed', 'stopped']);
          const rows = yield* issues.where(
            inArray(
              issueTable.id,
              over.map((r) => r.issue),
            ),
          );
          const issueOf = new Map(rows.map((i) => [i.id, i]));
          const latest = yield* current.runsOf(rows);
          for (const run of over) {
            const kind = resumeOf(run);
            const issue = issueOf.get(run.issue);
            if (!kind || !issue || latest.get(issue.id)?.id !== run.id || issue.archived) continue;
            if (yield* blockers.closed(issue)) continue;
            const board = yield* boards.byId(issue.board);
            if (!board) continue;
            const about = { issue: identifier(board, issue), board: board.key, title: issue.title };
            out.push({ ...about, stage: run.stage as 'failed' | 'stopped', kind, agent: run.agent, at: run.updated });
          }
          return out;
        }),
      stop: (who, issue) =>
        Effect.gen(function* stop() {
          const run = yield* current.runOf(issue);
          if (!isRunning(run)) return yield* new RunRefused({ message: 'It is not running.' });
          yield* mustOwn(who, run.agent);
          yield* card.stopRun(issue, `person:${who.email}`, 'stopped by its owner');
          return 'Stopping its T3 chat. Its worktree is kept.';
        }),
      decide: (who, issue, board, yes, text) =>
        Effect.gen(function* decide() {
          const words = oneLine(text);
          const by = `person:${who.email}`;
          if (issue.start?.state === 'ask' && issue.assignee?.kind === 'agent') {
            yield* mustOwn(who, issue.assignee.agent);
            yield* issues.log(issue.id, 'decided', by, '', '', `start: ${yes ? 'yes' : 'no'}`);
            if (yes) {
              yield* card.startRun(issue, board, by);
              yield* approval.approve(issue, who.email);
              return 'Started: it plans first.';
            }
            yield* issues.save(issue.id, { start: null });
            const backlog = yield* boards.roleStatus(board.id, 'backlog');
            const at = now();
            views.moveIssue(issue.id, { status: backlog.id, entered: at, updated: at });
            yield* issues.log(issue.id, 'moved', by, '', backlog.name, 'not started', { cause: 'run' });
            yield* issues.pushLinear(board, issue); // else Linear keeps Ready
            return `Moved to ${backlog.name}.`;
          }
          const run = yield* current.runOf(issue);
          if (!isRunning(run) || !run.ask) return yield* new RunRefused({ message: 'Nothing waits on you here.' });
          yield* mustOwn(who, run.agent);
          const kind = run.ask.kind;
          yield* issues.log(
            issue.id,
            'decided',
            by,
            '',
            '',
            `${kind}: ${yes ? 'yes' : 'no'}${words ? `: ${words}` : ''}`,
          );
          if (kind === 'merge') {
            if (!yes) {
              yield* sendDecide(run, 'merge', false, by);
              return 'Left open: merge it on GitHub when you want; Docket follows.';
            }
            views.save(run.id, { mergeAt: now() + UNDO_MS, updated: now() });
            yield* Effect.orDie(jobs.mergeOk(run.id, by, UNDO_MS));
            return `Merging in ${UNDO_MS / 1000} s.`;
          }
          if (kind === 'question') {
            if (!words) return yield* new RunRefused({ message: 'Write your answer first.' });
            yield* sendDecide(run, 'question', true, by, words);
            return 'Sent to the agent.';
          }
          if (kind === 'stop') {
            const asked = yield* requests.waitingStop(run.id);
            if (asked) {
              views.move(asked.id, { type: 'refused', why: yes ? 'its owner OK’d it' : 'its owner kept it' });
            }
            if (yes) yield* card.stopRun(issue, by, 'stopped on its owner’s word', 'unassigned');
            return yes ? 'Stopping its T3 chat.' : 'It finishes this run.';
          }
          // its chat went quiet: yes nudges it (the agent sends a "continue"), no stops the run here at once, freeing its slot
          if (kind === 'stalled') {
            if (yes) {
              yield* sendDecide(run, 'stalled', true, by);
              return 'Nudged: it carries on.';
            }
            yield* card.stopRun(issue, by, 'stopped: its chat went quiet');
            return 'Stopping its T3 chat. Its worktree is kept.';
          }
          yield* sendDecide(run, kind, yes, by, words);
          if (kind === 'plan') {
            return words ? 'Sent: it plans again.' : yes ? 'Approved: it starts the work.' : 'Declined: the run stops.';
          }
          return yes ? 'Yes, sent.' : 'No, sent.';
        }),
      undo: (who, issue) =>
        Effect.gen(function* undo() {
          const run = yield* current.runOf(issue);
          if (!isRunning(run) || !run.mergeAt) return yield* new RunRefused({ message: 'Nothing to undo.' });
          yield* mustOwn(who, run.agent);
          if (run.mergeAt <= now() || !(yield* Effect.orDie(jobs.undoMerge(run.id)))) {
            return yield* new RunRefused({ message: 'Too late to undo: it is merging.' });
          }
          views.save(run.id, { mergeAt: 0, updated: now() });
          yield* issues.log(issue.id, 'decided', `person:${who.email}`, '', '', 'merge: undone');
          return 'Undone: nothing was merged.';
        }),
      mergeOkRan: (runId, by) =>
        Effect.gen(function* mergeOkRan() {
          const run = views.run(runId);
          if (run?.stage !== 'merge_ok' || !run.mergeAt) return; // undone, stopped, or merged meanwhile
          views.save(run.id, { mergeAt: 0, updated: now() });
          yield* sendDecide(run, 'merge', true, by);
        }),
    } satisfies RunsAskService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        RunsViewService.layer,
        RunsCurrentService.layer,
        RunsBlockersService.layer,
        RunsApprovalService.layer,
        RunsCardService.layer,
        RunsRequestsService.layer,
      ),
    ),
  );
}
