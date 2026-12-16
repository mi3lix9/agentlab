// Every failure the Docket core names, as a tagged error (what the code branches on, with catchTag) carrying an evlog
// structured error (what the log says: why it happened and how to fix it). One catalog, one class per failure; T3's
// failures are @agentlab/t3's (named here as types: only the accounts entry imports that package).
import { errorText } from '@agentlab/platform/utils/text';
import type { ChatGone, T3Refused, T3Unreachable } from '@agentlab/t3';
import type { BoardNotFound, StatusMissing } from '@/features/boards/index.ts';
import type { IssueNotFound } from '@/features/issues/index.ts';
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Data, Schema } from 'effect';
import { defineErrorCatalog, type EvlogError } from 'evlog';

export type { ChatGone, T3Refused, T3Unreachable };

const DocketErrors = defineErrorCatalog('docket', {
  OWNER_STOPPED: {
    message: 'The owner stopped the chat in T3',
    status: 409,
    why: "An owner's stop in T3 is final: nothing sends to the chat by itself after it",
    fix: 'Nudge or Resume the card to start it again.',
  },
  LINK_DOWN: {
    message: 'The Docket service is not linked',
    status: 503,
    why: 'The link from this agent to the Docket service is down',
    fix: 'Nothing to do: reports wait in the outbox and go in order once the link is back. If it lasts, check the Docket service and the gate.',
  },
  DOCKET_REFUSED: {
    message: 'The Docket service refused the call',
    status: 409,
    why: 'Docket would not take it (a move its card does not allow any more)',
    fix: 'Nothing to do for a report: it is kept in the log and the next one goes on. If a card looks wrong, stop and start its run.',
  },
  HANDOVER_INCOMPLETE: {
    message: 'The hand-over is not whole',
    status: 422,
    why: 'The chat handed over without every plan step done or moved to a new issue',
    fix: 'Nothing to do: the chat is sent the missing steps, then the owner is asked.',
  },
  GITHUB_FAILED: {
    message: 'GitHub could not be asked',
    status: 502,
    why: 'The gh command could not run',
    fix: "Check the agent's GitHub sign-in (gh auth status in its terminal).",
  },
  RUN_MISSING: {
    message: 'No such Docket run on this agent',
    status: 404,
    why: "The run's record is not in runs.db (never started here, or removed)",
    fix: 'Start the card again from Docket.',
  },
  ISSUE_GONE: {
    message: 'Docket has no issue to give for the run',
    status: 404,
    why: "The Docket service has no such issue (or none of this agent's runs is for it), and the run kept none of its content",
    fix: 'Start the card again from Docket: the run then brings the issue with it.',
  },
  NOT_WAITING: {
    message: 'Nothing waits on that here',
    status: 409,
    why: "The owner's answer reached a run that no longer waits on it (answered already, or it moved on)",
    fix: 'Reload the card: it shows what the run waits on now.',
  },
});

type Entry = Exclude<keyof typeof DocketErrors, '_prefix' | '_codes' | 'is'>;

function explained(entry: Entry, why: string): EvlogError {
  return DocketErrors[entry]({ why: `${DocketErrors[entry].why}: ${why}` });
}

export class OwnerStopped extends Data.TaggedError('OwnerStopped')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new OwnerStopped({ why, cause: explained('OWNER_STOPPED', why) });
  }
}

export class LinkDown extends Data.TaggedError('LinkDown')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new LinkDown({ why, cause: explained('LINK_DOWN', why) });
  }
}

export class DocketRefused extends Data.TaggedError('DocketRefused')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new DocketRefused({ why, cause: explained('DOCKET_REFUSED', why) });
  }
}

export class HandoverIncomplete extends Data.TaggedError('HandoverIncomplete')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new HandoverIncomplete({ why, cause: explained('HANDOVER_INCOMPLETE', why) });
  }
}

export class GitHubFailed extends Data.TaggedError('GitHubFailed')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new GitHubFailed({ why, cause: explained('GITHUB_FAILED', why) });
  }
}

export class RunMissing extends Data.TaggedError('RunMissing')<{ why: string; cause: EvlogError }> {
  static of(runId: string) {
    return new RunMissing({ why: `no run ${runId}`, cause: explained('RUN_MISSING', runId) });
  }
}

// The issue a run needs is not on Docket and the run holds none of it: the run fails (a start brings it again).
export class IssueGone extends Data.TaggedError('IssueGone')<{ why: string; cause: EvlogError }> {
  static of(runId: string) {
    return new IssueGone({ why: `no issue for run ${runId}`, cause: explained('ISSUE_GONE', runId) });
  }
}

// An owner's answer the run does not wait on: the service gets a 409 with `why` as its message.
export class NotWaiting extends Data.TaggedError('NotWaiting')<{ why: string; cause: EvlogError }> {
  static of(why: string) {
    return new NotWaiting({ why, cause: explained('NOT_WAITING', why) });
  }
}

// What Docket refuses the people and agents who ask something of a run or a job, in words for them: the routes answer
// 404, 403, 400 and 409 (a tag ends in what it answers) and a 404 also hides whether the thing exists.
export class RunNotFound extends Schema.TaggedError<RunNotFound>()('RunNotFound', { message: Schema.String }) {}

export class RunForbidden extends Schema.TaggedError<RunForbidden>()('RunForbidden', { message: Schema.String }) {}

export class RunRefused extends Schema.TaggedError<RunRefused>()('RunRefused', { message: Schema.String }) {}

export class RunConflict extends Schema.TaggedError<RunConflict>()('RunConflict', { message: Schema.String }) {}

export class JobNotFound extends Schema.TaggedError<JobNotFound>()('JobNotFound', { message: Schema.String }) {}

export class JobForbidden extends Schema.TaggedError<JobForbidden>()('JobForbidden', { message: Schema.String }) {}

export class JobConflict extends Schema.TaggedError<JobConflict>()('JobConflict', { message: Schema.String }) {}

// A run-stuck job that could not be queued: the next change of its run tries again.
export class QueueUnreachable extends Data.TaggedError('QueueUnreachable')<{ why: string; message: string }> {
  static of(error: unknown) {
    const why = `the run-stuck job was not queued: ${errorText(error)}`;
    return new QueueUnreachable({ why, message: why });
  }
}

// What the card pipeline's steps fail with: its own refusal, or the issue, board or status they read gone.
export type CardFailure = RunRefused | IssueNotFound | BoardNotFound | StatusMissing;

export type DocketError =
  | T3Unreachable
  | T3Refused
  | ChatGone
  | OwnerStopped
  | LinkDown
  | DocketRefused
  | HandoverIncomplete
  | GitHubFailed
  | RunMissing
  | IssueGone
  | NotWaiting;
