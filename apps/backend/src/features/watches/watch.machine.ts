// A PR watch as a machine: one pull request's way to production, then its validation there. Pure: the watch jobs do the
// side effects (the exploration chat, the release poll, the checks, the wakes) and send it what happened; a move it does
// not allow throws. Its snapshot is kept on the watch's row in runs.db, and the hub card and the chat notices read its
// state, never a field.
//
//   mapping (the exploration writes the PR's claims and what to watch for) -> validating (code checks a check can follow
//   them) -> armed (PR open) -> waiting_release (merged) -> watching (in production, checks running) -> hit (a claim
//   not working or something new broke: one wake triages everything waiting) -> fixing (a fix PR in flight) -> watching
//   ... -> done when the window is over. fixing lasts while any fix is open (each fix keeps its own state on its hit's
//   row) and takes a new `hit` like watching does, so a new issue is triaged, and fixed when it is ours, while earlier
//   fixes wait on the owner; the wake goes back to fixing when one is still open. A hit that comes while the watch is
//   held, rolled back or already waking waits in its row; the next `hit` wakes for all of them: every hit is triaged,
//   there is no cap on wakes or fixes. needs_you holds it on the owner (allow its plan, sign in, connect, nothing can
//   see production, an error) and goes back where it was; paused_rollback while production runs a deploy without the PR (noted in hit and
//   fixing, which pause their checks and go there once over). Ends: done, stopped (the owner), expired (closed unmerged, or never released in
//   7 days). Every state that isn't over takes stop, and the window's end and the 7 days reach every state they apply to.
import { NEEDS, type NeedKind, type WatchState } from '@agentlab/core/watch';
import { DAY_MS, HOUR_MS } from '@agentlab/platform/utils/time';
import { and, assign, initialTransition, not, setup, transition, type SnapshotFrom } from 'xstate';
import { z } from 'zod';

export { MAX_HOURS, NEEDS, WATCH_STATES, watchOver, type NeedKind, type WatchState } from '@agentlab/core/watch';

export const Need = z.object({
  kind: z.enum(NEEDS),
  server: z.string(), // the connector, for signin and connect
  detail: z.string(),
});
export type Need = z.infer<typeof Need>;

const RESUMABLE = ['mapping', 'validating', 'armed', 'watching', 'hit', 'fixing', 'paused_rollback'] as const;
type Resumable = (typeof RESUMABLE)[number];

export const LIMITS = { repairs: 1 };
export const FIX_WAIT_MS = DAY_MS; // a fix still not merged or declined this long after the window: the watch ends

// Loose: a saved context keeps the keys an older version wrote.
export const WatchContext = z.looseObject({
  hours: z.number(), // the window after release
  need: Need.nullable(),
  resumeTo: z.enum([...RESUMABLE, '']), // where needs_you goes back to
  merged: z.boolean(),
  mergeSha: z.string(),
  releasedAt: z.number(), // epoch ms, 0 before release
  endsAt: z.number(), // epoch ms, 0 before release
  limitUntil: z.number().default(0), // epoch ms the window was last moved out to for a usage limit's reset, 0 if never
  wakes: z.number(), // triages started; names each one's job and file
  repairs: z.number(),
  windowOver: z.boolean(), // the window ended while a wake or fix ran
  rollbackAt: z.number(), // epoch ms production runs a deploy without the PR since; 0 when it runs the PR
  resumedAt: z.number().default(0), // epoch ms the watch last left needs_you, 0 if never; missed checks before it are not counted
  why: z.string(), // why it stopped, expired or is done
});
export type WatchContext = z.infer<typeof WatchContext>;

export type WatchEvent =
  | { type: 'mapped' } // the exploration handed over its claims and what to watch for
  | { type: 'repair' } // a check couldn't follow some of it: the same chat fixes them, once
  | { type: 'validated'; confirm: boolean } // a check can follow something; confirm: it reads what wasn't allowed before
  | { type: 'confirmed' } // the owner approved the watch's plan
  | { type: 'reconfirm' } // a running watch's checks read a tool its Allow didn't list: the owner is asked again
  | { type: 'no_signal'; detail: string } // nothing connected can see production for this repo
  | { type: 'answered' } // the owner said how they check production, or what to change: mapped again
  | { type: 'signin_lost'; server: string; detail: string }
  | { type: 'not_connected'; server: string; detail: string }
  | { type: 'signed_in' } // the connector is back
  | { type: 'failed'; detail: string } // a bug or a job out of tries
  | { type: 'retry' }
  | { type: 'merged'; sha: string }
  | { type: 'released'; at: number }
  | { type: 'closed' } // closed without merging
  | { type: 'aged' } // never released in 7 days
  | { type: 'hit' }
  | { type: 'triaged'; open: boolean } // open: a fix (this wake's or an earlier one) is still in flight
  | { type: 'fix_over'; open: boolean } // a fix ended; open: another is still in flight, so the watch stays in fixing
  | { type: 'rolled_back'; at: number }
  | { type: 'redeployed' }
  | { type: 'window_over'; at: number }
  | { type: 'extend'; endsAt: number; limitUntil?: number | undefined } // limitUntil: moved out by a usage limit's wait
  | { type: 'close_window'; at: number } // nothing is left to wait for: the window ends now
  | { type: 'stop'; by: string };

const AGED = {
  target: 'expired',
  guard: 'notReleased',
  actions: { type: 'why', params: { why: 'not released within 7 days' } },
} as const;
const CLOSED = {
  guard: 'notMerged',
  target: 'expired',
  actions: { type: 'why', params: { why: 'closed without merging' } },
} as const;
const DONE = {
  guard: 'windowEnded',
  target: 'done',
  actions: { type: 'why', params: { why: 'window over' } },
} as const;

// Before release the PR's merge and release are only noted: the claims aren't checked yet.
const beforeRelease = {
  merged: { actions: 'merged' },
  released: { actions: 'released' },
  closed: CLOSED,
  aged: AGED,
} as const;

const needIs = (kind: NeedKind[]) => ({ type: 'needIs' as const, params: { kind } });
const resumeIs = (to: Resumable) => ({ type: 'resumeIs' as const, params: { to } });

// The owner stops any watch that is not over.
const STOP = { stop: { target: 'stopped', actions: 'stoppedBy' } } as const;

const needOf = (kind: NeedKind, server: string, detail: string): Need => ({
  kind,
  server,
  detail: detail.slice(0, 500),
});

export const watchMachine = setup({
  types: { context: {} as WatchContext, events: {} as WatchEvent, input: {} as { hours: number } },
  guards: {
    confirmFirst: ({ event }) => event.type === 'validated' && event.confirm,
    released: ({ context }) => context.releasedAt > 0,
    notReleased: ({ context }) => context.releasedAt === 0,
    merged: ({ context }) => context.merged,
    notMerged: ({ context }) => !context.merged,
    repairsLeft: ({ context }) => context.repairs < LIMITS.repairs,
    fixesOpen: ({ event }) => (event.type === 'triaged' || event.type === 'fix_over') && event.open,
    fixesDone: ({ event }) => event.type === 'fix_over' && !event.open,
    notRolledBack: ({ context }) => context.rollbackAt === 0,
    windowEnded: ({ context, event }) =>
      event.type === 'window_over' && context.endsAt > 0 && event.at >= context.endsAt,
    fixWaitOver: ({ context, event }) =>
      event.type === 'window_over' && context.endsAt > 0 && event.at >= context.endsAt + FIX_WAIT_MS,
    windowWasOver: ({ context }) => context.windowOver,
    rolledBack: ({ context }) => context.rollbackAt > 0,
    inWindow: ({ context, event }) =>
      event.type === 'extend' && context.releasedAt > 0 && event.endsAt > context.endsAt,
    closable: ({ context, event }) =>
      event.type === 'close_window' && context.releasedAt > 0 && event.at < context.endsAt,
    needIs: ({ context }, params: { kind: NeedKind[] }) =>
      context.need !== null && params.kind.includes(context.need.kind),
    resumeIs: ({ context }, params: { to: Resumable }) => context.resumeTo === params.to,
  },
  actions: {
    merged: assign(({ event }) => (event.type === 'merged' ? { merged: true, mergeSha: event.sha } : {})),
    released: assign(({ context, event }) =>
      event.type === 'released' ? { releasedAt: event.at, endsAt: event.at + Math.round(context.hours * HOUR_MS) } : {},
    ),
    repaired: assign({ repairs: ({ context }) => context.repairs + 1 }),
    woke: assign({ wakes: ({ context }) => context.wakes + 1 }),
    extend: assign(({ event }) =>
      event.type === 'extend'
        ? {
            endsAt: event.endsAt,
            windowOver: false,
            ...(event.limitUntil === undefined ? {} : { limitUntil: event.limitUntil }),
          }
        : {},
    ),
    closeWindow: assign(({ event }) => (event.type === 'close_window' ? { endsAt: event.at } : {})),
    windowOver: assign({ windowOver: true }),
    rolledBack: assign(({ event }) => (event.type === 'rolled_back' ? { rollbackAt: event.at } : {})),
    redeployed: assign({ rollbackAt: 0 }),
    clearNeed: assign({ need: null, resumeTo: '' as const }),
    need: assign(({ event }) => {
      if (event.type === 'no_signal') return { need: needOf('no_signal', '', event.detail) };
      if (event.type === 'signin_lost') return { need: needOf('signin', event.server, event.detail) };
      if (event.type === 'not_connected') return { need: needOf('connect', event.server, event.detail) };
      if (event.type === 'failed') return { need: needOf('error', '', event.detail) };
      if (event.type === 'validated' || event.type === 'reconfirm') return { need: needOf('confirm', '', '') };
      return {};
    }),
    resumeTo: assign((_, params: { to: Resumable }) => ({ resumeTo: params.to })),
    why: assign((_, params: { why: string }) => ({ why: params.why })),
    stoppedBy: assign(({ event }) => (event.type === 'stop' ? { why: `stopped by ${event.by}` } : {})),
  },
}).createMachine({
  id: 'watch',
  initial: 'mapping',
  context: ({ input }) => ({
    hours: input.hours,
    need: null,
    resumeTo: '',
    merged: false,
    mergeSha: '',
    releasedAt: 0,
    endsAt: 0,
    limitUntil: 0,
    wakes: 0,
    repairs: 0,
    windowOver: false,
    rollbackAt: 0,
    resumedAt: 0,
    why: '',
  }),
  states: {
    mapping: {
      on: {
        mapped: { target: 'validating' },
        no_signal: { target: 'needs_you', actions: ['need', { type: 'resumeTo', params: { to: 'mapping' } }] },
        ...holds('mapping'),
        ...beforeRelease,
      },
    },
    validating: {
      on: {
        repair: { guard: 'repairsLeft', target: 'mapping', actions: 'repaired' },
        validated: [
          {
            guard: 'confirmFirst',
            target: 'needs_you',
            actions: ['need', { type: 'resumeTo', params: { to: 'armed' } }],
          },
          ...route(),
        ],
        no_signal: { target: 'needs_you', actions: ['need', { type: 'resumeTo', params: { to: 'mapping' } }] },
        ...holds('validating'),
        ...beforeRelease,
      },
    },
    armed: {
      on: {
        merged: { target: 'waiting_release', actions: 'merged' },
        released: { target: 'watching', actions: 'released' }, // merged and released between two polls
        closed: CLOSED,
        aged: AGED,
        ...holds('armed'),
      },
    },
    waiting_release: {
      on: {
        released: { target: 'watching', actions: 'released' },
        aged: AGED,
        ...holds('armed'),
      },
    },
    watching: {
      always: [
        { guard: 'windowWasOver', target: 'done', actions: { type: 'why', params: { why: 'window over' } } },
        { guard: 'rolledBack', target: 'paused_rollback' },
      ],
      on: {
        hit: { target: 'hit', actions: 'woke' },
        rolled_back: { guard: 'released', target: 'paused_rollback', actions: 'rolledBack' },
        window_over: DONE,
        extend: { guard: 'inWindow', actions: 'extend' },
        close_window: { guard: 'closable', actions: 'closeWindow' },
        ...holds('watching'),
      },
    },
    hit: {
      on: {
        triaged: [{ guard: 'fixesOpen', target: 'fixing' }, { target: 'watching' }],
        window_over: { guard: 'windowEnded', actions: 'windowOver' },
        extend: { guard: 'inWindow', actions: 'extend' },
        close_window: { guard: 'closable', actions: 'closeWindow' },
        rolled_back: { actions: 'rolledBack' }, // its checks pause; it goes to paused_rollback once triaged
        redeployed: { actions: 'redeployed' },
        ...holds('hit'),
      },
    },
    fixing: {
      on: {
        fix_over: { guard: 'fixesDone', target: 'watching' },
        // a new issue is triaged while a fix is in flight, unless production runs a deploy without the PR
        hit: { guard: 'notRolledBack', target: 'hit', actions: 'woke' },
        window_over: [
          {
            guard: 'fixWaitOver',
            target: 'done',
            actions: { type: 'why', params: { why: 'the fix waited a day after the window' } },
          },
          { guard: 'windowEnded', actions: 'windowOver' },
        ],
        extend: { guard: 'inWindow', actions: 'extend' },
        close_window: { guard: 'closable', actions: 'closeWindow' },
        rolled_back: { actions: 'rolledBack' },
        redeployed: { actions: 'redeployed' },
        ...holds('fixing'),
      },
    },
    paused_rollback: {
      on: {
        redeployed: { target: 'watching', actions: 'redeployed' },
        window_over: DONE,
        extend: { guard: 'inWindow', actions: 'extend' },
        close_window: { guard: 'closable', actions: 'closeWindow' },
        ...holds('paused_rollback'),
      },
    },
    needs_you: {
      on: {
        // approved: its plan is looked over again (nothing ran before), then it goes as far along as the PR is; a
        // running watch asked again goes straight back to its checks
        confirmed: [
          { guard: and([needIs(['confirm']), resumeIs('armed')]), target: 'validating', actions: 'clearNeed' },
          ...resume(['confirm']),
        ],
        answered: { guard: needIs(['no_signal', 'confirm']), target: 'mapping', actions: 'clearNeed' },
        signed_in: resume(['signin', 'connect', 'no_signal']),
        retry: resume(['error']),
        // a triage or fix that was running when it was held ends meanwhile: it goes back to where that one leads
        triaged: [
          { guard: and([resumeIs('hit'), 'fixesOpen']), actions: { type: 'resumeTo', params: { to: 'fixing' } } },
          { guard: resumeIs('hit'), actions: { type: 'resumeTo', params: { to: 'watching' } } },
        ],
        fix_over: {
          guard: and([resumeIs('fixing'), 'fixesDone']),
          actions: { type: 'resumeTo', params: { to: 'watching' } },
        },
        // what happens meanwhile is kept for when it goes on
        merged: { actions: 'merged' },
        released: { actions: 'released' },
        rolled_back: { guard: 'released', actions: 'rolledBack' },
        redeployed: { actions: 'redeployed' },
        extend: { guard: 'inWindow', actions: 'extend' },
        close_window: { guard: 'closable', actions: 'closeWindow' },
        closed: CLOSED,
        aged: AGED,
        window_over: DONE,
        // a confirm the owner hasn't answered stays the need: nothing new runs before they approve it
        signin_lost: { guard: not(needIs(['confirm'])), actions: 'need' },
        not_connected: { guard: not(needIs(['confirm'])), actions: 'need' },
        failed: { guard: not(needIs(['confirm'])), actions: 'need' },
        ...STOP,
      },
    },
    done: { type: 'final' },
    stopped: { type: 'final' },
    expired: { type: 'final' },
  },
});

// What holds any running state on the owner; it goes back to `from` once resolved.
function holds(from: Resumable) {
  const to = { type: 'resumeTo', params: { to: from } } as const;
  return {
    signin_lost: { target: 'needs_you', actions: ['need', to] },
    not_connected: { target: 'needs_you', actions: ['need', to] },
    failed: { target: 'needs_you', actions: ['need', to] },
    reconfirm: { target: 'needs_you', actions: ['need', to] },
    ...STOP,
  } as const;
}

// After validation, or back to armed: as far along as the PR already is.
function route() {
  return [
    { guard: 'released', target: 'watching' },
    { guard: 'merged', target: 'waiting_release' },
    { target: 'armed' },
  ] as const;
}

// Back where the watch was when its need came up (nothing could see production: explored again), as far along as the PR is now.
function resume(kinds: NeedKind[]) {
  const need = needIs(kinds);
  const to = (where: Resumable) => ({ type: 'resumeIs', params: { to: where } }) as const;
  const back = (where: Resumable) => ({ guard: and([need, to(where)]), target: where, actions: 'clearNeed' }) as const;
  return [
    { guard: and([need, needIs(['no_signal'])]), target: 'mapping', actions: 'clearNeed' },
    back('mapping'),
    back('validating'),
    { guard: and([need, to('armed'), 'released']), target: 'watching', actions: 'clearNeed' },
    { guard: and([need, to('armed'), 'merged']), target: 'waiting_release', actions: 'clearNeed' },
    back('armed'),
    back('watching'),
    back('hit'),
    back('fixing'),
    back('paused_rollback'),
  ] as const;
}

export type WatchSnapshot = SnapshotFrom<typeof watchMachine>;

export function freshWatch(hours: number): WatchSnapshot {
  return initialTransition(watchMachine, { hours })[0];
}

export function restoreWatch(state: WatchState, context: WatchContext): WatchSnapshot {
  // rows saved before resumedAt existed lack it
  return watchMachine.resolveState({ value: state, context: { ...context, resumedAt: context.resumedAt || 0 } });
}

export function watchState(snapshot: WatchSnapshot): WatchState {
  return snapshot.value;
}

export function canMove(snapshot: WatchSnapshot, event: WatchEvent): boolean {
  return snapshot.can(event);
}

// The next snapshot; an event its state does not take is a bug, so it throws.
export function moveWatch(snapshot: WatchSnapshot, event: WatchEvent): WatchSnapshot {
  if (!snapshot.can(event)) throw new Error(`a watch ${watchState(snapshot)} cannot take ${event.type}`);
  return transition(watchMachine, snapshot, event)[0];
}
