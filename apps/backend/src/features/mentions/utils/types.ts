import type { Companion } from '@agentlab/core/accounts';
import type { toDocket } from '@agentlab/core/docket-link';
import type { FsError } from '@agentlab/platform/io/errors';
import type { CancelledError, ReleasedError } from '@agentlab/platform/queue';
import type { DelayedError } from 'bullmq';
import type { Context } from 'effect';
import type { z } from 'zod';
import type { Ctx } from '@/core/agent-ctx.ts';
import type { mentionRun } from '@/features/mentions/utils/defs.ts';
import type { DispatchData } from '@/core/utils/docket-jobs.ts';
import type { Chats, ChatsService } from '@/features/chats/index.ts';
import type { records } from '@/features/companions/index.ts';
import type { MentionHostUnreachable, MentionRefused } from '@/features/mentions/errors.ts';
import type { MentionViewRow } from '@/features/mentions/view.schema.ts';

export type { Companion, MentionViewRow };

// ---- Docket's side ----

// The agent's report of a mention run it was dispatched.
export type MentionReport = z.output<(typeof toDocket)['mention']['input']>;

export type MentionCall = Extract<DispatchData, { call: 'runMention' }>;

// A mention run as an issue shows it.
export interface MentionSummary {
  id: string;
  agent: string;
  companion: string;
  comment: string;
  state: MentionViewRow['state'];
  thread: string;
  reason: string;
  asked: number;
  ended: number;
}

// ---- the agent's side ----

export type Mention = z.output<typeof mentionRun.schema>;
export type Checkpoint = (patch: Partial<Mention>) => Promise<void>;

// How a run's job ends otherwise: let go or cancelled (the queue's), delayed by a usage limit (the worker takes it), a
// folder it could not make, a move its machine does not take, or what the agent provides gave no answer.
export type MentionFailure =
  ReleasedError | CancelledError | DelayedError | FsError | MentionRefused | MentionHostUnreachable;

// What the run needs from the agent beside its rows: its context, chats, link and job queue.
export interface MentionHostApi {
  ctx: Ctx;
  chats: Chats;
  owners: Context.Service.Shape<typeof ChatsService>; // whose each chat is: the one the bridge uses, which holds the grants
  companions: Pick<typeof records, 'find' | 'ownerHandle' | 'ownTools'>; // the owner's companions (src/features/companions)
  pausedUntil(): Promise<number | undefined>;
  report(
    mentionId: string,
    state: 'started' | 'answered' | 'failed',
    extra: { thread?: string; reason?: string },
  ): Promise<void>;
  // one MCP message to the Docket service as the chat `thread` (its companion's tools); throws while the link is down
  mcp(
    thread: string,
    companion: string | undefined,
    message: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null>;
  stopping(m: Mention): Promise<void>; // a job that drives a cancelled run's stop
  pollMs: number;
  checkMs: readonly number[]; // after a stop is sent, T3 is read after each in turn (HALT_CHECK_MS)
  retryMs: number; // another stop is sent after this (HALT_RETRY_MS)
  stopped: AbortSignal; // the service stops: a run lets go (ReleasedError) at its next wait and reads nothing more
}
