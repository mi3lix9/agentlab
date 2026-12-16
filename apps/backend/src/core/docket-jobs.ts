// The Docket service's jobs as the features use them: Effects that fail with a QueueError. What changes something
// (a call to an agent, a notice, a Linear push, a merge after its Undo) is held until a transaction has committed when
// the work runs with `HeldJobs` (a bulk change); what reads or imports goes at once.
import type { QueueError } from '@agentlab/platform/io/errors';
import type { JobState, JobView } from '@agentlab/core/jobs';
import { Context, Effect, Layer } from 'effect';
import type { DispatchData, NotifyData } from './utils/docket-jobs.ts';

// A job and whom it is about: the issue, the agent it calls, the person it tells ('' : none).
export interface JobInfo {
  view: JobView;
  issue: string;
  agent: string;
  person: string;
  data: unknown; // the job's own data
}

type Queued<A> = Effect.Effect<A, QueueError>;

export interface DocketJobsApi {
  dispatch(data: DispatchData): Queued<void>;
  notify(data: NotifyData): Queued<void>;
  mergeOk(runId: string, by: string, delayMs: number): Queued<void>;
  undoMerge(runId: string): Queued<boolean>; // false: it already ran (too late to undo)
  linearPush(board: string, issue: string): Queued<void>;
  linearSchedule(board: string, on: boolean): Queued<void>;
  linearImport(board: string, person: string): Queued<string>; // the job's id
  linearRepair(board: string): Queued<string>; // the job's id ('' : one is already waiting)
  runStuck(runId: string, atMs: number): Queued<void>; // a look at `atMs` whether the queued run turned stuck
  ofIssue(issue: string): Queued<JobView[]>;
  list(state?: JobState): Queued<JobInfo[]>;
  find(id: string): Queued<JobInfo | undefined>;
  retry(id: string): Queued<boolean>; // false: it is not a failed job
  dismiss(id: string): Queued<boolean>;
  failedFor(agents: string[]): Queued<JobInfo[]>; // failed calls to these agents
  // every job in line or running for the board or its issues, cancelled as `by` (the queue's cancel); how many
  cancelFor(board: string, issues: string[], by: string): Queued<number>;
}

// Where the jobs a change would queue wait for the commit.
export interface Held {
  readonly hold: (call: Queued<unknown>) => void;
}

// The held jobs the work in this fiber queues through (undefined: the queue itself).
export const HeldJobs = Context.Reference<Held | undefined>('agentlab/HeldJobs', { defaultValue: () => undefined });

// What a bulk change holds, and `send` to queue it in order once it committed (never after a rollback).
export function heldJobs(): { held: Held; send: Queued<void> } {
  const calls: Queued<unknown>[] = [];
  return {
    held: {
      hold: (call) => {
        calls.push(call);
      },
    },
    send: Effect.suspend(() => Effect.forEach(calls, (call) => call, { discard: true })),
  };
}

export class DocketJobs extends Context.Service<DocketJobs, DocketJobsApi>()('agentlab/DocketJobs') {
  // `api`: the queue's jobs; a held call answers at once, so a change in a transaction never waits on the queue
  static make(api: DocketJobsApi): DocketJobsApi {
    const later = <A>(call: Queued<A>, answer: A): Queued<A> =>
      Effect.gen(function* later() {
        const held = yield* HeldJobs;
        if (!held) return yield* call;
        held.hold(call);
        return answer;
      });
    return {
      linearImport: (board, person) => api.linearImport(board, person),
      linearRepair: (board) => api.linearRepair(board),
      ofIssue: (issue) => api.ofIssue(issue),
      list: (state) => api.list(state),
      find: (id) => api.find(id),
      retry: (id) => api.retry(id),
      dismiss: (id) => api.dismiss(id),
      failedFor: (agents) => api.failedFor(agents),
      cancelFor: (board, issues, by) => api.cancelFor(board, issues, by),
      dispatch: (d) => later(api.dispatch(d), undefined),
      notify: (d) => later(api.notify(d), undefined),
      mergeOk: (runId, by, delayMs) => later(api.mergeOk(runId, by, delayMs), undefined),
      undoMerge: (runId) => later(api.undoMerge(runId), true),
      linearPush: (board, issue) => later(api.linearPush(board, issue), undefined),
      linearSchedule: (board, on) => later(api.linearSchedule(board, on), undefined),
      runStuck: (runId, atMs) => later(api.runStuck(runId, atMs), undefined),
    };
  }

  static layer(api: DocketJobsApi): Layer.Layer<DocketJobs> {
    return Layer.succeed(DocketJobs, DocketJobs.make(api));
  }
}
