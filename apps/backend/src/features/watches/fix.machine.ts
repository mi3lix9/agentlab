// A hit's way to a fix, as a machine: triage (the wake reads the evidence) -> drafting (the same chat, on the default
// model, writes the fix in its own worktree) -> pr_open (a draft PR as the owner) -> reviewed (the companion's review as
// its GitHub App, or the agent's own) -> waiting_owner (one card: Merge / Not now) -> merging (6 s for an Undo) ->
// merge_running (GitHub merges it; no Undo) -> merged. Triage may end
// it at once (dismissed: noise or not this PR, or an issue of this PR that another issue's fix PR covers: coveredBy);
// the owner may decline; failed says why. Nothing merges without the
// owner's tap, and the merge runs as the owner.
// A colleague's open PR that already fixes the issue is adopted instead of drafting one (drafting -> pr_open, `adopted`
// set): the chat reviews it without posting anything on it, a changes verdict asks nothing of the owner but to read the
// findings (changes_asked; they may merge it on GitHub), a head that moves is reviewed again (moved), and once it is
// merged, by the owner's Merge or on GitHub, it goes on to released (in production) and confirmed (a check after its
// release no longer saw the issue). A PR that fixes it and is already merged, a colleague's or the owner's own, is
// adopted straight into merged (adopted_merged) and followed the same way. Pure; the hit's row keeps the snapshot.
import type { FixState } from '@agentlab/core/watch';
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import { z } from 'zod';

export { FIX_STATES, type FixState } from '@agentlab/core/watch';

export const FixPr = z.object({
  repo: z.string(),
  number: z.number(),
  url: z.string(),
});
export type FixPr = z.infer<typeof FixPr>;

export const Adopted = z.object({
  by: z.string(), // the PR's author
  title: z.string(),
});
export type Adopted = z.infer<typeof Adopted>;

// Loose: a saved context keeps the keys an older version wrote; one saved before a field existed gets its default.
export const FixContext = z.looseObject({
  verdict: z.enum(['', 'ours', 'not_ours', 'noise']),
  summary: z.string(), // triage's words: what broke and why
  pr: FixPr.nullable(),
  sha: z.string(), // the commit the review saw (the head when it was opened, without a review): the merge takes only it
  review: z.enum(['', 'approve', 'changes', 'none']),
  reviewUrl: z.string(),
  why: z.string(), // why it failed, or the last merge refusal
  by: z.string(), // who merged or declined
  approval: z.string(), // the owner's signed Merge (approval.ts), read again before GitHub is asked to merge
  coveredBy: z.string().default(''), // the hit whose fix PR also fixes this one, '' when it has its own
  adopted: Adopted.nullable().default(null), // set when the PR is a colleague's that the watch took instead of drafting one
  findings: z.string().default(''), // what the review of an adopted PR found
  releasedAt: z.number().default(0), // epoch ms an adopted PR reached production, 0 before
});
export type FixContext = z.infer<typeof FixContext>;

export type FixEvent =
  | { type: 'verdict'; verdict: 'ours' | 'not_ours' | 'noise'; summary: string }
  | { type: 'covered'; by: string; summary: string } // ours too, but the fix PR of the hit `by` fixes it together
  | { type: 'pr_opened'; pr: FixPr; sha: string }
  | { type: 'adopted'; pr: FixPr; sha: string; by: string; title: string } // an open PR of someone else fixes it
  | { type: 'adopted_merged'; pr: FixPr; sha: string; by: string; title: string; mergedBy: string } // a PR that fixes it is already merged
  | { type: 'moved'; sha: string } // an adopted PR's head moved: it is reviewed again
  | { type: 'reviewed'; verdict: 'approve' | 'changes'; url: string; sha: string; findings?: string } // sha: the commit the review saw
  | { type: 'review_skipped'; why: string } // no companion could review it: the owner reads it themselves
  | { type: 'offered' } // the owner's card is out
  | { type: 'merge'; by: string; approval: string } // approval: the owner's signed Merge, checked again when it runs
  | { type: 'undo' } // the owner took the merge back within its 6 s
  | { type: 'run' } // the 6 s are over: GitHub is asked to merge, too late for an Undo
  | { type: 'merged' }
  | { type: 'released'; at: number } // an adopted PR is in production
  | { type: 'confirmed' } // a check after its release no longer saw the issue
  | { type: 'merge_failed'; why: string }
  | { type: 'decline'; by: string }
  | { type: 'failed'; why: string }
  | { type: 'stopped'; why: string }; // the owner stopped the watch: nothing more runs or is offered

// Every fix not yet merging on GitHub ends with its watch.
const STOPPED = { stopped: { target: 'dismissed', actions: 'why' } } as const;

export const fixMachine = setup({
  types: { context: {} as FixContext, events: {} as FixEvent },
  guards: {
    ours: ({ event }) => event.type === 'verdict' && event.verdict === 'ours',
    adopted: ({ context }) => context.adopted !== null,
    asksChanges: ({ context }) => context.adopted !== null && context.review === 'changes',
  },
  actions: {
    verdict: assign(({ event }) =>
      event.type === 'verdict' ? { verdict: event.verdict, summary: event.summary.slice(0, 2000) } : {},
    ),
    covered: assign(({ event }) =>
      event.type === 'covered'
        ? { verdict: 'ours' as const, summary: event.summary.slice(0, 2000), coveredBy: event.by }
        : {},
    ),
    pr: assign(({ event }) => (event.type === 'pr_opened' ? { pr: event.pr, sha: event.sha } : {})),
    adopt: assign(({ event }) =>
      event.type === 'adopted' || event.type === 'adopted_merged'
        ? { pr: event.pr, sha: event.sha, adopted: { by: event.by.slice(0, 100), title: event.title.slice(0, 300) } }
        : {},
    ),
    moved: assign(({ event }) =>
      event.type === 'moved' ? { sha: event.sha, review: '' as const, reviewUrl: '', findings: '', why: '' } : {},
    ),
    reviewed: assign(({ event }) =>
      event.type === 'reviewed'
        ? {
            review: event.verdict,
            reviewUrl: event.url,
            sha: event.sha,
            findings: (event.findings ?? '').slice(0, 4000),
          }
        : event.type === 'review_skipped'
          ? { review: 'none' as const, why: event.why.slice(0, 500) }
          : {},
    ),
    released: assign(({ event }) => (event.type === 'released' ? { releasedAt: event.at } : {})),
    by: assign(({ event }) =>
      event.type === 'merge'
        ? { by: event.by, approval: event.approval }
        : event.type === 'decline'
          ? { by: event.by }
          : event.type === 'adopted_merged'
            ? { by: event.mergedBy }
            : {},
    ),
    why: assign(({ event }) => ('why' in event ? { why: event.why.slice(0, 500) } : {})),
  },
}).createMachine({
  id: 'fix',
  initial: 'triage',
  context: {
    verdict: '',
    summary: '',
    pr: null,
    sha: '',
    review: '',
    reviewUrl: '',
    why: '',
    by: '',
    approval: '',
    coveredBy: '',
    adopted: null,
    findings: '',
    releasedAt: 0,
  },
  states: {
    triage: {
      on: {
        verdict: [
          { guard: 'ours', target: 'drafting', actions: 'verdict' },
          { target: 'dismissed', actions: 'verdict' },
        ],
        covered: { target: 'dismissed', actions: 'covered' },
        failed: { target: 'failed', actions: 'why' },
        ...STOPPED,
      },
    },
    drafting: {
      on: {
        pr_opened: { target: 'pr_open', actions: 'pr' },
        adopted: { target: 'pr_open', actions: 'adopt' },
        adopted_merged: { target: 'merged', actions: ['adopt', 'by'] }, // in already: no review, no Merge offer
        failed: { target: 'failed', actions: 'why' },
        ...STOPPED,
      },
    },
    pr_open: {
      on: {
        reviewed: { target: 'reviewed', actions: 'reviewed' },
        review_skipped: { target: 'reviewed', actions: 'reviewed' },
        moved: { guard: 'adopted', actions: 'moved' }, // the head moved while it was being reviewed
        merged: { guard: 'adopted', target: 'merged' }, // merged on GitHub before the review was done
        decline: { guard: 'adopted', target: 'declined', actions: 'by' }, // closed on GitHub
        failed: { target: 'failed', actions: 'why' },
        ...STOPPED,
      },
    },
    reviewed: {
      on: {
        offered: [{ guard: 'asksChanges', target: 'changes_asked' }, { target: 'waiting_owner' }],
        ...STOPPED,
      },
    },
    waiting_owner: {
      on: {
        merge: { target: 'merging', actions: 'by' },
        decline: { target: 'declined', actions: 'by' },
        merged: { target: 'merged' }, // the owner merged it on GitHub
        moved: { guard: 'adopted', target: 'pr_open', actions: 'moved' },
        ...STOPPED,
      },
    },
    changes_asked: {
      on: {
        decline: { target: 'declined', actions: 'by' },
        merged: { target: 'merged' }, // the owner merged it on GitHub anyway
        moved: { target: 'pr_open', actions: 'moved' },
        ...STOPPED,
      },
    },
    merging: {
      on: {
        run: { target: 'merge_running' },
        undo: { target: 'waiting_owner' },
        merge_failed: { target: 'waiting_owner', actions: 'why' }, // its job out of tries before it ran
        ...STOPPED,
      },
    },
    merge_running: {
      on: {
        merged: { target: 'merged' },
        merge_failed: { target: 'waiting_owner', actions: 'why' },
      },
    },
    merged: { on: { released: { guard: 'adopted', target: 'released', actions: 'released' } } },
    released: { on: { confirmed: { target: 'confirmed' } } },
    confirmed: { type: 'final' },
    dismissed: { type: 'final' },
    declined: { type: 'final' },
    failed: { type: 'final' },
  },
});

export type FixSnapshot = SnapshotFrom<typeof fixMachine>;

export function freshFix(): FixSnapshot {
  return initialTransition(fixMachine)[0];
}

// A saved context with the fields that rows saved before they existed lack put back to their defaults.
export function completeFix(context: FixContext): FixContext {
  return {
    ...context,
    coveredBy: context.coveredBy || '',
    adopted: context.adopted ?? null,
    findings: context.findings || '',
    releasedAt: context.releasedAt || 0,
  };
}

export function restoreFix(state: FixState, context: FixContext): FixSnapshot {
  return fixMachine.resolveState({ value: state, context: completeFix(context) });
}

export function fixState(snapshot: FixSnapshot): FixState {
  return snapshot.value;
}

// The next snapshot; an event its state does not take is a bug, so it throws.
export function moveFix(snapshot: FixSnapshot, event: FixEvent): FixSnapshot {
  if (!snapshot.can(event)) throw new Error(`a fix ${fixState(snapshot)} cannot take ${event.type}`);
  return transition(fixMachine, snapshot, event)[0];
}

// Whether the watch's fix step is done (an adopted PR still goes on from merged to released and confirmed).
export function fixOver(state: FixState): boolean {
  return (
    state === 'merged' ||
    state === 'released' ||
    state === 'confirmed' ||
    state === 'dismissed' ||
    state === 'declined' ||
    state === 'failed'
  );
}
