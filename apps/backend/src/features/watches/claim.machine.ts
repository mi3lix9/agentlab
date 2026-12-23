// One claim of a PR as a machine: proposed (the exploration wrote it down) -> watching (released: each check judges it)
// -> confirmed (two checks in a row saw it working) / failing (a check saw it not working) / not_confirmed (the window
// ended first) / not_observable (waiting for traffic: three checks in a row couldn't tell, so no traffic has shown it
// yet, and its checks go on until one does, moving it to working or failing; a row stored so before this waits too) /
// set_aside. A failing claim whose failure triage finds a false alarm goes back to watching. A claim no data source can ever show
// (`unconfirmable`: the planner or a check says so, with a reason) is set aside by itself and never holds the watch;
// the owner can set a claim waiting for traffic aside too, and put either back. A confirmed claim can still fail on a
// later check. A claim not confirmed or failing wakes the model: its report is kept here. Pure; the claim's row keeps
// the snapshot.
import { CHECK_VERDICTS, Evidence, type CheckVerdict, type ClaimState } from '@agentlab/core/watch';
import { and, assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import { z } from 'zod';

export { CLAIM_STATES, type ClaimState } from '@agentlab/core/watch';

export const CONFIRM_AFTER = 2; // checks in a row that saw it working
export const UNCLEAR_AFTER = 3; // checks in a row that couldn't tell

// Loose: a saved context keeps the keys an older version wrote.
export const ClaimContext = z.looseObject({
  verdict: z.enum([...CHECK_VERDICTS, '']), // the last check's
  checkedAt: z.number(), // epoch ms of the last check, 0 before the first
  working: z.number(), // checks in a row that saw it working
  unclear: z.number(), // checks in a row that couldn't tell
  evidence: z.array(Evidence),
  detail: z.string(), // why it is in its state, in words
  aside: z.enum(['', 'owner', 'unconfirmable']).default(''), // who set it aside: the owner, or the watch (it can never be seen)
  report: z.string(), // the model's look into it
});
export type ClaimContext = z.infer<typeof ClaimContext>;

export type ClaimEvent =
  | { type: 'arm' } // released: its checks start
  | { type: 'unobservable'; why: string } // no data source can ever show it, said before any check (planner, validation)
  | { type: 'unconfirmable'; why: string } // a check concluded the same
  | { type: 'checked'; verdict: CheckVerdict; why: string; evidence: Evidence[]; at: number }
  | { type: 'cleared'; why: string } // triage found its failure a false alarm
  | { type: 'unconfirmed'; detail: string } // the window ended before it was confirmed
  | { type: 'set_aside' } // the owner: the watch stops waiting for traffic on it
  | { type: 'restore' } // the owner puts it back
  | { type: 'report'; text: string };

const verdictIs = (v: CheckVerdict) => ({ type: 'verdictIs' as const, params: { v } });

export const claimMachine = setup({
  types: { context: {} as ClaimContext, events: {} as ClaimEvent },
  guards: {
    verdictIs: ({ event }, params: { v: CheckVerdict }) => event.type === 'checked' && event.verdict === params.v,
    confirms: ({ context }) => context.working + 1 >= CONFIRM_AFTER,
    unseen: ({ context }) => context.unclear + 1 >= UNCLEAR_AFTER,
  },
  actions: {
    checked: assign(({ context, event }) => {
      if (event.type !== 'checked') return {};
      return {
        verdict: event.verdict,
        checkedAt: event.at,
        working: event.verdict === 'working' ? context.working + 1 : 0,
        unclear: event.verdict === 'unclear' ? context.unclear + 1 : 0,
        evidence: event.evidence.slice(0, 5),
        detail: event.why.slice(0, 500),
      };
    }),
    detail: assign(({ event }) =>
      'detail' in event
        ? { detail: event.detail.slice(0, 500) }
        : 'why' in event
          ? { detail: event.why.slice(0, 500) }
          : {},
    ),
    // judged anew: what the false check counted no longer holds
    cleared: assign(({ event }) =>
      event.type === 'cleared'
        ? { verdict: 'unclear' as const, working: 0, unclear: 0, evidence: [], detail: event.why.slice(0, 500) }
        : {},
    ),
    asideAuto: assign(({ event }) =>
      'why' in event ? { aside: 'unconfirmable' as const, detail: event.why.slice(0, 500) } : {},
    ),
    asideOwner: assign({ aside: 'owner' as const }),
    // back, waiting for traffic: its checks start again
    restored: assign({ aside: '' as const, unclear: UNCLEAR_AFTER, working: 0 }),
    report: assign(({ event }) => (event.type === 'report' ? { report: event.text.slice(0, 2000) } : {})),
  },
}).createMachine({
  id: 'claim',
  initial: 'proposed',
  context: { verdict: '', checkedAt: 0, working: 0, unclear: 0, evidence: [], detail: '', aside: '', report: '' },
  states: {
    proposed: {
      on: {
        arm: { target: 'watching' },
        unobservable: { target: 'set_aside', actions: 'asideAuto' },
      },
    },
    watching: {
      on: {
        checked: [
          { guard: verdictIs('not_working'), target: 'failing', actions: 'checked' },
          { guard: and([verdictIs('working'), 'confirms']), target: 'confirmed', actions: 'checked' },
          { guard: and([verdictIs('unclear'), 'unseen']), target: 'not_observable', actions: 'checked' },
          { actions: 'checked' },
        ],
        unconfirmed: { target: 'not_confirmed', actions: 'detail' },
        unobservable: { target: 'set_aside', actions: 'asideAuto' },
        unconfirmable: { target: 'set_aside', actions: 'asideAuto' },
      },
    },
    confirmed: {
      on: {
        checked: [{ guard: verdictIs('not_working'), target: 'failing', actions: 'checked' }, { actions: 'checked' }],
      },
    },
    not_confirmed: { on: { report: { actions: 'report' } } },
    failing: {
      on: {
        checked: { actions: 'checked' },
        cleared: { target: 'watching', actions: 'cleared' },
        report: { actions: 'report' },
      },
    },
    not_observable: {
      on: {
        // a claim waiting for traffic is checked again, also one stored before waiting existed
        checked: [
          { guard: verdictIs('not_working'), target: 'failing', actions: 'checked' },
          { guard: and([verdictIs('working'), 'confirms']), target: 'confirmed', actions: 'checked' },
          { guard: verdictIs('working'), target: 'watching', actions: 'checked' },
          { actions: 'checked' },
        ],
        unconfirmable: { target: 'set_aside', actions: 'asideAuto' },
        set_aside: { target: 'set_aside', actions: 'asideOwner' },
      },
    },
    set_aside: { on: { restore: { target: 'not_observable', actions: 'restored' } } },
  },
});

export type ClaimSnapshot = SnapshotFrom<typeof claimMachine>;

export function freshClaim(): ClaimSnapshot {
  return initialTransition(claimMachine)[0];
}

export function restoreClaim(state: ClaimState, context: ClaimContext): ClaimSnapshot {
  return claimMachine.resolveState({ value: state, context });
}

// The next snapshot; an event its state does not take is a bug, so it throws.
export function moveClaim(snapshot: ClaimSnapshot, event: ClaimEvent): ClaimSnapshot {
  if (!snapshot.can(event)) throw new Error(`a claim ${snapshot.value} cannot take ${event.type}`);
  return transition(claimMachine, snapshot, event)[0];
}

// Not observable for lack of traffic: its checks go on, and the watch does not end while it waits. A claim stored as
// not observable before this existed waits too; its next check says whether it can ever be seen.
export function claimWaiting(state: ClaimState, _context: ClaimContext): boolean {
  return state === 'not_observable';
}

// Whether its checks still judge it.
export function claimChecked(state: ClaimState, context: ClaimContext): boolean {
  return state === 'watching' || state === 'confirmed' || state === 'failing' || claimWaiting(state, context);
}

// Settled for the verdict: it will not change on its own any more.
export function claimSettled(state: ClaimState, context: ClaimContext): boolean {
  return state !== 'proposed' && state !== 'watching' && !claimWaiting(state, context);
}
