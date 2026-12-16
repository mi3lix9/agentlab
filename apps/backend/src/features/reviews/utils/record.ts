// The one record of what happened to a review: each step is a `trace` event on the review's key (its task's key, or its
// request's id until the task exists), which conversations.trace reads back as the review's timeline.
import type { ReviewEntry } from './shapes.ts';
import { COMP } from './host.ts';

// What a step is, for whoever reads the trace back: the machine's moves, the gate's decisions, what the ladder chose, what
// publishing did, what a restart picked up and what the review-guard refused.
export const STEPS = [
  'requested',
  'gated',
  'joined',
  'waiting',
  'waited',
  'started',
  'sized',
  'climbed',
  'asked_owner',
  'answered',
  'handed',
  'publishing',
  'posted',
  'publish_failed',
  'done',
  'failed',
  'stopped',
  'resumed',
  'reopened',
  'guard_refused',
  'status',
  'told',
  'handed_back',
  'chat', // the chat state manager settled the review's chat or made it active (chat-state)
] as const;
export type Step = (typeof STEPS)[number];

export interface Trace {
  actor: string; // who or what did it: a person's name, the owner, 'system', 'job', 'github', 'docket'
  outcome?: string | undefined; // what came of it, one short line
  link?: string | undefined; // where to look (a review, a message, a chat)
  data?: Record<string, unknown>; // the facts of the step
  ok?: boolean; // false for a step that went wrong
  at?: number; // when it happened, for a step recorded after the fact (default: now)
}

// What `detail` holds: the step and what it did, as the trace reads it back.
export interface Recorded {
  step: Step;
  outcome?: string;
  link?: string;
  data?: Record<string, unknown>;
}

// The key a review's steps are recorded on: its task's key, else the request's (its job's id), else its PR.
export function keyOfEntry(e: ReviewEntry): string {
  return e.task ?? e.job ?? e.id ?? '';
}

// Record one step of the review `key`; `title` is how the step reads in a list.
export function record(key: string, step: Step, title: string, t: Trace): void {
  const detail: Recorded = {
    step,
    ...(t.outcome ? { outcome: t.outcome } : {}),
    ...(t.link ? { link: t.link } : {}),
    ...(t.data ? { data: t.data } : {}),
  };
  COMP.event('trace', title, {
    task: key,
    to: t.actor,
    detail: JSON.stringify(detail),
    ok: t.ok ?? true,
    ...(t.at ? { at: t.at } : {}),
  });
}
