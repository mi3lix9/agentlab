// The batch: every review asked for while others are queued or running. It lives in the companion's state with its card
// message, its entries (one per pull request) and the batches that ended, which are kept for reviews continued in T3; and the
// stacks under review. What the rest of the review code reads of them, with nothing of the card, the queue or GitHub.
import { DAY_MS } from '@agentlab/platform/utils/time';
import { chat } from '@/features/channels/index.ts';
import type { Asker, ReviewBatch, ReviewEntry, ReviewStack } from './shapes.ts';
import { REVIEW_ENDS, reviewState, type WaitWhy } from '@/features/reviews/review.machine.ts';
import { state } from './host.ts';
import { now } from './lookup.ts';

// Why a review whose chat is paused waits, by the task's pause.
export const PAUSED_WHY: Readonly<Record<string, WaitWhy>> = { limit: 'limit', signin: 'sign_in', slot: 'slot' };

// Whether the entry was stopped for a newer review of its PR.
export const superseded = (e: ReviewEntry): boolean => e.state === 'stopped' && Boolean(e.replaced_by);

// The batch's entry for this PR while it is queued or running, or null.
export function going(prId: string): ReviewEntry | null {
  return run().findLast((e) => e.id === prId && [null, 'asked'].includes(verdictOf(e))) ?? null;
}

// Whether the entry's review has not started: requested, or held by its job (waiting, with no chat yet).
export function notStarted(e: ReviewEntry): boolean {
  return !e.task && (e.state === 'requested' || e.state === 'waiting');
}

// The batch's entry for this PR while its job waits to start it, or null.
export function queuedEntry(prId: string): ReviewEntry | null {
  return run().find((e) => e.id === prId && notStarted(e)) ?? null;
}

// A review of this PR waits for its job to start it.
export function queued(prId: string): boolean {
  return queuedEntry(prId) !== null;
}

// The colleagues following this review.
export function askers(e: ReviewEntry): Asker[] {
  return e.for ?? [];
}

// Their name as the chat knows it now (it learns names after the first look), else as it was when they asked.
export function askerName(a: Asker): string {
  const now = chat.name(a.user);
  return now && now !== a.user ? now : a.name;
}

// The current batch, or null. {channel, thread (null: the card is top level), card, prs: [entry]}.
export function batch(): ReviewBatch | null {
  return state.review_batch ?? null;
}

export function run(): ReviewEntry[] {
  return batch()?.prs ?? [];
}

// Where the batch's replies go: the card's own thread, or the thread the card sits in.
export function threadOf(b: ReviewBatch): string | null {
  return b.thread || b.card || null;
}

const ENDED_KEPT_MS = 3 * DAY_MS; // how long an ended batch is kept (tasks.FOLLOW_FOR_MS: a chat is followed that long)

export function endedBatches(): ReviewBatch[] {
  return state.review_ended ?? [];
}

function endedAt(b: ReviewBatch): number {
  return Math.max(0, ...(b.prs ?? []).map((e) => e.ended ?? 0));
}

// Keep ended batch b, its card and entries, for reviews continued in T3; batches older than ENDED_KEPT_MS go.
export function keepEnded(b: ReviewBatch): void {
  const at = now();
  const kept = endedBatches().filter((x) => x.card !== b.card && at - endedAt(x) < ENDED_KEPT_MS);
  state.review_ended = [...kept, b];
}

// The batch entry e is in: the live batch, or one that ended.
export function batchOf(e: ReviewEntry): ReviewBatch | null {
  const b = batch();
  if (b?.prs?.includes(e)) return b;
  return endedBatches().find((x) => x.prs?.includes(e)) ?? null;
}

// The newest entry of review task k, in the live batch or one that ended.
export function entryOfTask(k: string): ReviewEntry | null {
  for (const b of [batch(), ...endedBatches().toReversed()]) {
    const e = b?.prs?.findLast((x) => x.task === k);
    if (e) return e;
  }
  return null;
}

export type Verdict = 'approved' | 'changes' | 'failed' | 'stopped' | 'asked';
export const VERDICTS: Readonly<Record<Verdict, readonly [string, string]>> = {
  approved: [':white_check_mark:', 'Approved'],
  changes: [':octagonal_sign:', 'Changes requested'],
  failed: [':x:', 'Failed'],
  stopped: [':black_square_for_stop:', 'Stopped'],
  asked: [':raised_hand:', 'Waiting for your answer'],
};

// How the review ended (fsm.REVIEW_ENDS), or null while it is queued or running.
export function verdictOf(e: ReviewEntry): Verdict | null {
  const s = reviewState(e.state);
  return REVIEW_ENDS.includes(s) ? (s as Verdict) : null;
}

// The stacks under review (finished ones are dropped).
export function stacksNow(): ReviewStack[] {
  return state.review_stacks ?? [];
}

export function stackLabel(repo: string, number: number): string {
  return `${repo.split('/').at(-1)} stack #${number}`;
}
