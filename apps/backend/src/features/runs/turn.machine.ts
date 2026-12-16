// A chat's turn as a run follows it, moved by what the agent reads in T3's database (@agentlab/t3/db's readTurn):
// a message the run owes it, T3 taking it, the turn running, and how it ended. An owner's stop is final: in
// owner_stopped the chat takes no message the run owes it by itself (a reminder, a carry-on), only one its owner asked
// for (their Nudge) or a turn they start in T3. Pure: a move it does not allow is refused (`can`), never forced.
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import { z } from 'zod';

// how T3 shows the turn ended (@agentlab/t3/db's TurnEnd)
export type Ended = 'finished' | 'failed' | 'limit' | 'restart_cut' | 'owner_stopped';

export type TurnEvent =
  | { type: 'owe'; key: string } // the run owes the chat a message by itself
  | { type: 'nudge'; key: string } // its owner asked for one
  | { type: 'landed' } // T3 has the message owed (its message id shows)
  | { type: 'ran'; run: string } // T3 shows a run going in the chat (or a chat it started)
  | { type: 'ended'; run: string; how: Ended }
  | { type: 'gone' }; // archived or deleted in T3

export interface TurnContext {
  key: string; // the message owed or last sent ('' : none yet)
  run: string; // the newest run seen ('' : none yet)
}

const OWED = { target: 'owed', actions: 'rememberKey' } as const;
const RAN = { target: 'running', actions: 'rememberRun' } as const;
const GONE = { gone: { target: 'gone' } } as const;
// a settled turn: the run may owe it a message, and a new run (its owner's, or T3's continuation) runs it again
const SETTLED = { on: { owe: OWED, nudge: OWED, ran: RAN, ...GONE } } as const;

export const turnMachine = setup({
  types: { context: {} as TurnContext, events: {} as TurnEvent },
  guards: {
    how: ({ event }, params: { how: Ended }) => event.type === 'ended' && event.how === params.how,
  },
  actions: {
    rememberKey: assign({ key: ({ event }) => ('key' in event ? event.key : '') }),
    rememberRun: assign({ run: ({ event }) => ('run' in event ? event.run : '') }),
  },
}).createMachine({
  id: 'turn',
  initial: 'idle',
  context: { key: '', run: '' },
  states: {
    idle: { on: { owe: OWED, nudge: OWED, ran: RAN, ...GONE } },
    owed: { on: { landed: { target: 'running' }, ran: RAN, nudge: OWED, ...GONE } },
    running: {
      on: {
        nudge: OWED, // its owner's Nudge of a chat that runs but went quiet
        ran: { actions: 'rememberRun' },
        ended: [
          { guard: { type: 'how', params: { how: 'finished' } }, target: 'finished', actions: 'rememberRun' },
          { guard: { type: 'how', params: { how: 'failed' } }, target: 'failed', actions: 'rememberRun' },
          { guard: { type: 'how', params: { how: 'limit' } }, target: 'limit', actions: 'rememberRun' },
          { guard: { type: 'how', params: { how: 'restart_cut' } }, target: 'cut', actions: 'rememberRun' },
          { target: 'owner_stopped', actions: 'rememberRun' },
        ],
        ...GONE,
      },
    },
    finished: SETTLED,
    failed: SETTLED,
    limit: { on: { ran: RAN, ...GONE } }, // the resumer continues it after the reset, never the run
    cut: SETTLED,
    owner_stopped: { on: { nudge: OWED, ran: RAN, ...GONE } }, // final until its owner acts
    gone: { type: 'final' },
  },
});

export type TurnSnapshot = SnapshotFrom<typeof turnMachine>;
export type TurnState =
  'idle' | 'owed' | 'running' | 'finished' | 'failed' | 'limit' | 'cut' | 'owner_stopped' | 'gone';
export const SavedTurn = z.looseObject({
  state: z.enum(['idle', 'owed', 'running', 'finished', 'failed', 'limit', 'cut', 'owner_stopped', 'gone']),
  key: z.string(),
  run: z.string(),
});
export type SavedTurn = z.infer<typeof SavedTurn>;

export function freshTurn(): TurnSnapshot {
  return initialTransition(turnMachine)[0];
}

export function saveTurn(snapshot: TurnSnapshot): SavedTurn {
  return { state: snapshot.value, ...snapshot.context };
}

export function restoreTurn(saved: SavedTurn | undefined): TurnSnapshot {
  if (!saved) return freshTurn();
  return turnMachine.resolveState({ value: saved.state, context: { key: saved.key, run: saved.run } });
}

// The turn after event, or undefined when its state does not take it (a reminder to a chat its owner stopped).
export function turnStep(snapshot: TurnSnapshot, event: TurnEvent): TurnSnapshot | undefined {
  if (!snapshot.can(event)) return undefined;
  return transition(turnMachine, snapshot, event)[0];
}

// What T3 shows, as the turn's events in order: the owed message landed, a run going, how the newest one ended.
export function observed(
  snapshot: TurnSnapshot,
  seen: { state: 'running' | 'none' | Ended; run: string; landed: boolean; gone: boolean },
): TurnEvent[] {
  if (seen.gone) return [{ type: 'gone' }];
  const out: TurnEvent[] = [];
  if (snapshot.value === 'owed' && seen.landed) out.push({ type: 'landed' });
  if (seen.state === 'running') out.push({ type: 'ran', run: seen.run });
  else if (seen.state !== 'none' && (snapshot.value === 'running' || seen.run !== snapshot.context.run)) {
    // the run it followed ended, or one it never saw ran and ended between two looks
    if (snapshot.value !== 'running') out.push({ type: 'ran', run: seen.run });
    out.push({ type: 'ended', run: seen.run, how: seen.state });
  }
  return out;
}

// The turn after all of these events, each one it takes.
export function follow(snapshot: TurnSnapshot, events: TurnEvent[]): TurnSnapshot {
  let now = snapshot;
  for (const e of events) now = turnStep(now, e) ?? now;
  return now;
}
