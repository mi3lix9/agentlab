// The runs of Docket's issues as the rest of the service reads them: each as its agent last reported it with what Docket
// asked of it shown over it (utils/view.ts), and the requests Docket makes. The rules of the pipeline are in utils/.
import type { Stage } from '@agentlab/core/docket-model';
import { Effect, Context, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { newId } from '@/core/utils/ids.ts';
import type { RequestPayload, REQUEST_CAUSES, REQUEST_KINDS } from './view.schema.ts';
import {
  RunsViewRepository,
  type BlockerFacts,
  type BlockRow,
  type IssueMove,
  type RequestRow,
} from './view.repository.ts';
import type { RequestEvent } from './request.machine.ts';
import { moved } from './utils/requests.ts';
import type { RunRow } from './utils/rows.ts';
import { shown } from './utils/view.ts';

export interface NewRequest {
  run: string;
  kind: (typeof REQUEST_KINDS)[number];
  cause: (typeof REQUEST_CAUSES)[number];
  by: string;
  payload?: RequestPayload;
}

export interface RunViewsApi {
  // as a card shows it
  run(id: string): RunRow | undefined;
  // as the agent last reported it
  reported(id: string): RunRow | undefined;
  // the newest run of each issue, by issue id
  latest(issues: string[]): Map<string, RunRow>;
  ofIssues(issues: string[]): RunRow[];
  ofAgents(agents: string[], stages?: readonly Stage[]): RunRow[];
  // the ids of an issue's runs, the newest first
  idsOf(issue: string, limit: number): string[];
  countOf(issue: string): number;
  inStage(stage: Stage): string[];
  create(run: RunRow): void;
  save(id: string, patch: Partial<RunRow>): void;
  // Docket asks something of a run: a request waiting to be sent
  ask(request: NewRequest): RequestRow;
  request(id: string): RequestRow | undefined;
  // the one way a request's state moves: its machine takes the event (IllegalStateError when its state does not)
  move(id: string, event: RequestEvent): RequestRow | undefined;
  pending(run: string): RequestRow[];
  // what may tell the agent the repository when none is set: the issue's latest comments and its links
  hints(issue: string): { comments: string[]; links: string[] };
  issuesOn(board: string): string[];
  // the issues `blocker` blocks (a Linear-only one has no id)
  blocking(blocker: string): (string | null)[];
  boardOf(issue: string): string | undefined;
  blockedBy(issues: string[]): BlockRow[];
  blockerFacts(ids: string[]): BlockerFacts[];
  boardKeys(ids: string[]): { id: string; key: string }[];
  moveIssue(id: string, to: IssueMove): void;
  approve(id: string, by: string, text: string): void;
  pickedSince(issue: string, since: number): boolean;
}

export class RunsViewService extends Context.Service<RunsViewService, RunViewsApi>()('agentlab/runs/RunsViewService', {
  make: Effect.gen(function* runViews() {
    const { now } = yield* DocketBase;
    const repo = yield* RunsViewRepository;
    const shownAll = (rows: RunRow[]) => {
      const requests = repo.pending(rows.map((r) => r.id));
      return rows.map((r) => shown(r, requests));
    };
    const service: RunViewsApi = {
      run: (id) => {
        const row = repo.get(id);
        return row && shownAll([row])[0];
      },
      reported: (id) => repo.get(id),
      latest: (issues) => {
        const rows = repo.latestOf(issues);
        const seen = new Map(shownAll([...rows.values()]).map((r) => [r.id, r]));
        return new Map([...rows].map(([issue, row]) => [issue, seen.get(row.id) ?? row]));
      },
      ofIssues: (issues) => shownAll(repo.ofIssues(issues)),
      // a resume shows a stopped or failed run queued, so those are read too and filtered as shown
      ofAgents: (agents, stages) =>
        shownAll(repo.ofAgents(agents, stages && [...stages, 'stopped', 'failed'])).filter(
          (r) => !stages || stages.includes(r.stage),
        ),
      idsOf: (issue, limit) => repo.newest(issue, limit).map((r) => r.id),
      countOf: (issue) => repo.countOf(issue),
      inStage: (stage) => repo.inStage(stage),
      create: (run) => {
        repo.insert(run);
      },
      save: (id, patch) => {
        repo.save(id, patch);
      },
      ask: (r) => {
        const row: RequestRow = {
          id: newId(),
          runId: r.run,
          kind: r.kind,
          cause: r.cause,
          by: r.by,
          payload: r.payload ?? {},
          state: 'queued',
          why: '',
          createdMs: now(),
          sentMs: 0,
        };
        repo.addRequest(row);
        return row;
      },
      request: (id) => repo.request(id),
      move: (id, event) => {
        const request = repo.request(id);
        if (!request) return undefined;
        const next = moved(request, event);
        repo.saveRequest(id, { state: next.state, why: next.why, sentMs: next.sentMs });
        return next;
      },
      pending: (run) => repo.pending([run]),
      hints: (...a) => repo.hints(...a),
      issuesOn: (...a) => repo.issuesOn(...a),
      blocking: (...a) => repo.blocking(...a),
      boardOf: (...a) => repo.boardOf(...a),
      blockedBy: (...a) => repo.blockedBy(...a),
      blockerFacts: (...a) => repo.blockerFacts(...a),
      boardKeys: (...a) => repo.boardKeys(...a),
      moveIssue: (...a) => {
        repo.moveIssue(...a);
      },
      approve: (...a) => {
        repo.approve(...a);
      },
      pickedSince: (...a) => repo.pickedSince(...a),
    };
    return service;
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(RunsViewRepository.layer));
}
