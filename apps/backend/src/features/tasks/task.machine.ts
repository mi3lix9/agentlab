// A companion task's lifecycle as a machine: the turn under way (running), a question it waits on (asking), a usage-limit
// or sign-in wait (paused) and the end of a turn with its outcome (ended); idle is a task with no turn yet. Pure: the
// task record's turn, question, paused, stop_cause and pause_closed fields are its context, written back only by
// utils/lifecycle.ts's send() after an event moved the machine, and the phase the hub shows is derived from its state.
import type { Phase } from '@agentlab/core/companion-model';
import { assign, setup, type SnapshotFrom } from 'xstate';
import type { Outcome, Pause, Place, Turn, TurnBy } from './utils/shapes.ts';

export type StopCause = 'agentlab' | 'person';

export interface TaskContext {
  turn: Turn;
  question: boolean; // the agent waits on an answer to its question
  pause: Pause | null;
  stopCause: StopCause | null; // who stopped its last turn; cleared by the next turn
  pauseClosed: string | null; // why its last usage-limit wait ended cancelled
  waitingOwner: boolean; // an item of its ledger waits on the owner
}

export type TaskEvent =
  | { type: 'begin'; by: TurnBy; place: Place; at: number; who?: string } // a message (the owner's, a colleague's, a decision) starts a turn
  | { type: 'retake'; by: TurnBy; place: Place; at: number; who?: string } // the running turn is taken over by a newer message
  | { type: 'nudged'; at: string } // the running turn got its one follow-up for an answer
  | { type: 'question'; asked: boolean }
  | { type: 'owner_waiting'; waiting: boolean } // the ledger's item waiting on the owner came or went
  | { type: 'pause'; pause: Pause } // a usage limit, an expired sign-in or a held review slot
  | { type: 'resume' }
  | { type: 'pause_told'; at: number } // the companion said "continue" to a sign-in or slot wait
  | { type: 'pause_untold' } // the "continue" was refused: it is told again on a later pass
  | { type: 'pause_checked'; at: number } // the companion looked whether a limit wait was cancelled or settled
  | { type: 'pause_cancelled'; why: string } // the limit's wait was cancelled or settled, or the owner stopped the turn
  | { type: 'end'; outcome: Outcome; at: number; person?: boolean } // person: T3 shows a person stopped it
  | { type: 'stop_sent' } // the owner's Stop (or a held review's) is on its way: no restart's cut
  | { type: 'stop_cleared' }; // nothing was interrupted, or the slot wait its stop made is over: a restart's cut counts again

export const taskMachine = setup({
  types: { context: {} as TaskContext, events: {} as TaskEvent },
  guards: {
    asked: ({ context }) => context.question,
    asking: ({ event }) => event.type === 'question' && event.asked,
    notAsking: ({ event }) => event.type === 'question' && !event.asked,
  },
  actions: {
    begin: assign(({ context, event }) =>
      event.type === 'begin'
        ? {
            turn: {
              n: (context.turn.n ?? 0) + 1,
              by: event.by,
              place: event.place,
              ...(event.who ? { who: event.who } : {}),
              state: 'running' as const,
              outcome: '' as const,
              at: event.at,
              ended: 0,
            },
            pause: null,
            pauseClosed: null,
            stopCause: null,
          }
        : {},
    ),
    // a newer message is a new thing to answer: the earlier answers and the follow-up do not stand for it
    retake: assign(({ context, event }) => {
      if (event.type !== 'retake') return {};
      const { nudged: _nudged, who: _who, ...rest } = context.turn;
      return {
        turn: { ...rest, by: event.by, place: event.place, since: event.at, ...(event.who ? { who: event.who } : {}) },
      };
    }),
    nudged: assign(({ context, event }) =>
      event.type === 'nudged' ? { turn: { ...context.turn, nudged: event.at } } : {},
    ),
    question: assign(({ event }) => (event.type === 'question' ? { question: event.asked } : {})),
    ownerWaiting: assign(({ event }) => (event.type === 'owner_waiting' ? { waitingOwner: event.waiting } : {})),
    pause: assign(({ event }) => (event.type === 'pause' ? { pause: event.pause } : {})),
    resume: assign({ pause: () => null }),
    told: assign(({ context, event }) =>
      event.type === 'pause_told' && context.pause ? { pause: { ...context.pause, told: event.at } } : {},
    ),
    untold: assign(({ context }) => {
      if (!context.pause) return {};
      const { told: _told, ...rest } = context.pause;
      return { pause: rest };
    }),
    checked: assign(({ context, event }) =>
      event.type === 'pause_checked' && context.pause ? { pause: { ...context.pause, checked: event.at } } : {},
    ),
    cancelPause: assign(({ event }) =>
      event.type === 'pause_cancelled' ? { pause: null, pauseClosed: event.why } : {},
    ),
    end: assign(({ context, event }) =>
      event.type === 'end'
        ? {
            turn: { ...context.turn, state: 'ended' as const, outcome: event.outcome, ended: event.at },
            pause: null,
            stopCause: event.person ? (context.stopCause ?? ('person' as const)) : context.stopCause,
          }
        : {},
    ),
    stopSent: assign({ stopCause: () => 'agentlab' as const }),
    stopCleared: assign({ stopCause: () => null }),
  },
}).createMachine({
  id: 'task',
  initial: 'idle',
  context: {
    turn: {},
    question: false,
    pause: null,
    stopCause: null,
    pauseClosed: null,
    waitingOwner: false,
  },
  // what changes no state: the ledger's waiting item, a question asked while no turn runs, a pause a record kept past its
  // turn's end, and the stop's cause
  on: {
    owner_waiting: { actions: 'ownerWaiting' },
    question: { actions: 'question' },
    resume: { actions: 'resume' },
    stop_sent: { actions: 'stopSent' },
    stop_cleared: { actions: 'stopCleared' },
  },
  states: {
    idle: {
      on: {
        begin: [
          { guard: 'asked', target: 'asking', actions: 'begin' },
          { target: 'running', actions: 'begin' },
        ],
      },
    },
    running: {
      on: {
        question: [{ guard: 'asking', target: 'asking', actions: 'question' }, { actions: 'question' }],
        retake: { actions: 'retake' },
        nudged: { actions: 'nudged' },
        pause: { target: 'paused', actions: 'pause' },
        pause_cancelled: { actions: 'cancelPause' },
        end: { target: 'ended', actions: 'end' },
      },
    },
    asking: {
      on: {
        question: [{ guard: 'notAsking', target: 'running', actions: 'question' }, { actions: 'question' }],
        retake: { actions: 'retake' },
        nudged: { actions: 'nudged' },
        pause: { target: 'paused', actions: 'pause' },
        pause_cancelled: { actions: 'cancelPause' },
        end: { target: 'ended', actions: 'end' },
      },
    },
    paused: {
      on: {
        retake: { actions: 'retake' },
        pause: { actions: 'pause' }, // a sign-in's wait replaces a limit's
        resume: [
          { guard: 'asked', target: 'asking', actions: 'resume' },
          { target: 'running', actions: 'resume' },
        ],
        pause_told: { actions: 'told' },
        pause_untold: { actions: 'untold' },
        pause_checked: { actions: 'checked' },
        pause_cancelled: [
          { guard: 'asked', target: 'asking', actions: 'cancelPause' },
          { target: 'running', actions: 'cancelPause' },
        ],
        end: { target: 'ended', actions: 'end' },
      },
    },
    ended: {
      on: {
        begin: [
          { guard: 'asked', target: 'asking', actions: 'begin' },
          { target: 'running', actions: 'begin' },
        ],
      },
    },
  },
});

export type TaskSnapshot = SnapshotFrom<typeof taskMachine>;
export type TaskState = 'idle' | 'running' | 'asking' | 'paused' | 'ended';

export function stateOf(snapshot: TaskSnapshot): TaskState {
  return snapshot.value;
}

// The machine's state for a record's stored turn, question and pause: a turn that is not running has no pause.
export function stateFor(turn: Turn, question: boolean, pause: Pause | null): TaskState {
  if (turn.state === 'ended') return 'ended';
  if (turn.state !== 'running') return 'idle';
  if (pause) return 'paused';
  return question ? 'asking' : 'running';
}

// What the hub shows of the task: waiting on the owner first, then the turn's state (an ended turn's outcome).
export function phaseOf(snapshot: TaskSnapshot): Phase {
  const { context } = snapshot;
  if (context.waitingOwner) return 'waiting_owner';
  switch (stateOf(snapshot)) {
    case 'running':
      return 'working';
    case 'asking':
      return 'waiting_answer';
    case 'paused':
      return 'paused';
    case 'idle':
    case 'ended': {
      const out = context.turn.outcome || 'answered';
      if (out === 'asked') return 'waiting_answer';
      return out === 'silent' ? 'answered' : out;
    }
  }
}
