// A companion's @mention run as a machine: which state it may go to from which, on what fact. Pure: the mention-run
// job does the side effects (the chat, the reply's comment) and sends it what happened; a move it does not allow
// throws. Its snapshot is kept on the mention's row in runs.db, so a job picked up again goes on from it.
//
//   dispatched -> started (its chat runs) -> reminded (the chat ended without a reply: told once) -> replied (handed
//   over) -> answered (posted as its comment). A chat still going after GIVE_UP_MS, or whose job was cancelled, is
//   stopped: stopping (a stop must be sent to T3) -> confirming (sent; T3 is read until its run shows settled) ->
//   failed, with why; HALT_CHECKS reads that still see it running send another stop, and HALT_TRIES stops (sent or
//   refused) that did not settle it leave it stuck (its owner stops it in T3). failed: it could not go on, with why.
import { HALT_CHECKS, HALT_TRIES } from '@agentlab/core/docket-model';
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import { z } from 'zod';

export const MENTION_STATES = [
  'dispatched',
  'started',
  'reminded',
  'replied',
  'stopping',
  'confirming',
  'answered',
  'failed',
  'stuck',
] as const;
export type MentionState = (typeof MENTION_STATES)[number];

export const MentionContext = z.looseObject({
  thread: z.string(),
  startedMs: z.number(), // when its chat started (epoch ms), for GIVE_UP_MS
  reply: z.string(),
  why: z.string(), // why it failed, is being stopped, or is stuck
  halts: z.number().optional(), // stops sent to T3 (or that it refused) since it was stopping; none on a row from before them
  checks: z.number().optional(), // reads of T3 since the last stop was sent
  haltWhy: z.string().optional(), // what the last stop step saw: T3's refusal, its run still going, or settled
});
export type MentionContext = z.infer<typeof MentionContext>;

export type MentionEvent =
  | { type: 'chat'; thread: string; atMs: number } // its chat started, or the thread's earlier chat took the follow-up
  | { type: 'ended_silent' } // the chat ended without handing over a reply
  | { type: 'replied'; reply: string }
  | { type: 'overdue' } // GIVE_UP_MS passed with the chat still going
  | { type: 'cancel'; by: string } // its job was cancelled
  // its chat's stop, each a fact read from T3 or got from its stop call (why: what it saw)
  | { type: 'interrupt_sent'; why: string }
  | { type: 'interrupt_failed'; why: string }
  | { type: 'chat_settled'; why: string } // T3's database shows no run of the chat going
  | { type: 'still_running'; why: string }
  | { type: 'posted' }
  | { type: 'fail'; why: string };

const STOP = {
  overdue: { target: 'stopping', actions: { type: 'why', params: { why: 'it took over an hour' } } },
  cancel: { target: 'stopping', actions: 'cancelWhy' },
} as const;

export const mentionMachine = setup({
  types: { context: {} as MentionContext, events: {} as MentionEvent },
  guards: {
    haltTriesLeft: ({ context }) => (context.halts ?? 0) + 1 < HALT_TRIES,
    haltTriesSent: ({ context }) => (context.halts ?? 0) >= HALT_TRIES,
    haltChecksLeft: ({ context }) => (context.checks ?? 0) + 1 < HALT_CHECKS,
  },
  actions: {
    chat: assign(({ event }) => (event.type === 'chat' ? { thread: event.thread, startedMs: event.atMs } : {})),
    reply: assign({ reply: ({ context, event }) => (event.type === 'replied' ? event.reply : context.reply) }),
    why: assign({
      why: (_, params: { why?: string }) => params.why ?? '',
    }),
    eventWhy: assign({ why: ({ event }) => (event.type === 'fail' ? event.why.slice(0, 2000) : '') }),
    cancelWhy: assign({ why: ({ event }) => (event.type === 'cancel' ? `cancelled by ${event.by}` : '') }),
    countHalt: assign({ halts: ({ context }) => (context.halts ?? 0) + 1, checks: 0 }),
    countCheck: assign({ checks: ({ context }) => (context.checks ?? 0) + 1 }),
    haltWhy: assign({ haltWhy: ({ event }) => ('why' in event ? event.why.slice(0, 2000) : '') }),
  },
}).createMachine({
  id: 'mention',
  initial: 'dispatched',
  context: { thread: '', startedMs: 0, reply: '', why: '', halts: 0, checks: 0, haltWhy: '' },
  states: {
    dispatched: {
      on: {
        chat: { target: 'started', actions: 'chat' },
        fail: { target: 'failed', actions: 'eventWhy' },
        cancel: { target: 'failed', actions: 'cancelWhy' }, // no chat started yet
      },
    },
    started: {
      on: { ended_silent: { target: 'reminded' }, replied: { target: 'replied', actions: 'reply' }, ...STOP },
    },
    reminded: {
      on: {
        ended_silent: {
          target: 'failed',
          actions: { type: 'why', params: { why: 'the chat ended without an answer' } },
        },
        replied: { target: 'replied', actions: 'reply' },
        ...STOP,
      },
    },
    replied: {
      on: {
        posted: { target: 'answered' },
        fail: { target: 'failed', actions: 'eventWhy' },
        cancel: { target: 'failed', actions: 'cancelWhy' }, // its chat had ended
      },
    },
    stopping: {
      on: {
        chat_settled: { target: 'failed', actions: 'haltWhy' },
        interrupt_sent: { target: 'confirming', actions: ['countHalt', 'haltWhy'] },
        interrupt_failed: [
          { guard: 'haltTriesLeft', actions: ['countHalt', 'haltWhy'] },
          { target: 'stuck', actions: ['countHalt', 'haltWhy'] },
        ],
      },
    },
    confirming: {
      on: {
        chat_settled: { target: 'failed', actions: 'haltWhy' },
        still_running: [
          { guard: 'haltChecksLeft', actions: ['countCheck', 'haltWhy'] },
          { guard: 'haltTriesSent', target: 'stuck', actions: ['countCheck', 'haltWhy'] },
          { target: 'stopping', actions: ['countCheck', 'haltWhy'] },
        ],
      },
    },
    answered: { type: 'final' },
    failed: { type: 'final' },
    stuck: { type: 'final' },
  },
});

export type MentionSnapshot = SnapshotFrom<typeof mentionMachine>;

export function freshMention(): MentionSnapshot {
  return initialTransition(mentionMachine)[0];
}

// A row saved overdue (before stopping and confirming) comes back stopping, so its stop is sent and confirmed.
export function restoreMention(state: MentionState | 'overdue', context: MentionContext): MentionSnapshot {
  const value = state === 'overdue' ? 'stopping' : state;
  const why = state === 'overdue' ? 'it took over an hour' : context.why;
  return mentionMachine.resolveState({ value, context: { halts: 0, checks: 0, haltWhy: '', ...context, why } });
}

export function mentionState(snapshot: MentionSnapshot): MentionState {
  return snapshot.value;
}

// The next snapshot; an event its state does not take is a bug, so it throws.
export function moveMention(snapshot: MentionSnapshot, event: MentionEvent): MentionSnapshot {
  if (!snapshot.can(event)) throw new Error(`a mention run ${mentionState(snapshot)} cannot take ${event.type}`);
  return transition(mentionMachine, snapshot, event)[0];
}

// What the Docket service hears of a state (null: one it does not show); stuck is a failure saying its chat goes on.
export function reportOf(
  snapshot: MentionSnapshot,
): { state: 'started' | 'answered' | 'failed'; reason?: string } | null {
  const { why, haltWhy } = snapshot.context;
  switch (mentionState(snapshot)) {
    case 'started':
      return { state: 'started' };
    case 'answered':
      return { state: 'answered' };
    case 'failed':
      return { state: 'failed', reason: why };
    case 'stuck':
      return { state: 'failed', reason: `${why}, and its T3 chat is still running (${haltWhy}): stop it in T3` };
    case 'dispatched':
    case 'reminded':
    case 'replied':
    case 'stopping':
    case 'confirming':
      return null;
  }
}
