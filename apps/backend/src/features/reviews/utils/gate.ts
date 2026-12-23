// The one gate a review passes: asked for or about to start, `gate` says go, queue, hold (and why) or refuse (and why),
// from facts gathered once. A fact left out is a check not made, so the same table serves a request that has just come
// in and a job that is about to open the review's chat. Its answer is recorded and told by request.ts.
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import type { Source } from './shapes.ts';
import { waitWords, type ReviewState, type WaitWhy } from '@/features/reviews/review.machine.ts';

// What anyone who asks for a review hears while the Reviews switch is off.
export const OFF = 'Reviews are turned off right now.';

export const REFUSALS = [
  'reviews_off',
  'author_paused',
  'no_app',
  'no_installation',
  'github_unreachable',
  'pr_closed',
  'already_going',
  'same_head',
] as const;
export type Refusal = (typeof REFUSALS)[number];

// What the gate decided. go: the review is taken in turn; queue follow: the colleague follows the review already queued or
// running at this head; queue replace or behind: the PR was pushed since the running one started, which is stopped for a
// new one (replace) or finishes first (behind); hold: it waits (`why`) and looks again in `retryMs`; refuse: it is turned
// down, with the words to tell the asker.
export type Decision =
  | { kind: 'go' }
  | { kind: 'queue'; mode: 'follow' | 'behind' | 'replace' }
  | { kind: 'hold'; why: WaitWhy; retryMs: number; until?: number }
  | { kind: 'refuse'; why: Refusal; text: string };

// Who asks, and how: a colleague (`by`) or the owner (none); `approvedBy`: the owner approved a colleague's ask.
export interface GateRequest {
  source: Source;
  by: string | null;
  approvedBy: string | null;
}

// The GitHub App as the request meets it: set up and installed on the repository, or not.
export type AppFact = 'ready' | 'none' | { notInstalled: string } | { unreachable: string };

// Where the PR's review stands right now: nothing going; queued, or running at the PR's head (a colleague follows it);
// running at an older head.
export type GoingFact = 'none' | 'queued' | 'running' | 'running_older';

// The running review: its state ('waiting' too while its chat is paused or asks, `why` which), and whether it posted at
// its head.
export interface RunningFact {
  state: ReviewState;
  why?: WaitWhy;
  published: boolean;
}

const PAUSES: ReadonlySet<WaitWhy> = new Set(['limit', 'sign_in', 'slot']);

// A review still being read or only paused, with nothing posted, may be stopped for a newer one.
export const replaceable = (r: RunningFact | undefined): boolean => {
  if (!r || r.published) return false;
  return r.state === 'reviewing' || (r.state === 'waiting' && r.why !== undefined && PAUSES.has(r.why));
};

// What the start of a review has to wait for.
export interface StartFacts {
  agentUp: boolean;
  earlierRunning: boolean; // a review of this PR other than its own runs
  limitedUntil: number | null; // when the agent's usage limit lets go (epoch ms)
  signedOut: boolean; // a running review waits for the agent's sign-in
  slotsFull: boolean; // "Reviews at a time" has no room
  now: number;
}

export interface GateFacts {
  id: string; // owner/repo#N
  reviewsOn: boolean;
  paused: boolean; // the PR's author paused its reviews
  isAuthor: boolean; // the asker is the PR's author
  app?: AppFact;
  prState?: string; // the PR as GitHub has it: open | closed | merged
  going?: GoingFact;
  running?: RunningFact; // the running review the batch follows, if it does
  reviewedAtHead?: boolean; // the PR's head is the one its latest review published
  start?: StartFacts;
}

export const AGENT_WAIT_MS = 15 * SECOND_MS; // a start waits this long while the agent restarts, without using up a try
export const SLOT_LOOK_MS = 3 * SECOND_MS; // a start waits this long for "Reviews at a time" to have room, without using up a try
export const LIMIT_LOOK_MS = 10 * MINUTE_MS; // a start held by the usage limit looks again this often at the latest

// What a colleague who asks for a paused PR's review hears.
export const pausedText = (id: string): string =>
  `${id} is paused: its author paused it, and they can say "resume reviews" to turn it back on`;

export const noAppText = (): string =>
  'the GitHub App is not set up yet (Secrets: github-app-id.txt and github-app-key.pem)';

const refuse = (why: Refusal, text: string): Decision => ({ kind: 'refuse', why, text });
const hold = (why: WaitWhy, retryMs: number, until?: number): Decision => ({
  kind: 'hold',
  why,
  retryMs,
  ...(until ? { until } : {}),
});

// What a waiting review's job says while it holds (the jobs page shows it).
export const HOLD_JOB_TEXT: Readonly<Partial<Record<WaitWhy, string>>> = {
  agent_restart: 'the agent is restarting',
  earlier_review: 'the earlier review of it',
  limit: 'the usage limit',
  sign_in: "the agent's sign-in",
  slot: 'a free slot',
};

// Why each refusal turns a review down, in a few words for the trace.
const REFUSED_BECAUSE: Readonly<Record<Refusal, string>> = {
  reviews_off: 'reviews are turned off',
  author_paused: 'the author paused reviews',
  no_app: 'the GitHub App is not set up',
  no_installation: 'the GitHub App is not installed on the repository',
  github_unreachable: 'GitHub did not answer',
  pr_closed: 'the PR is closed',
  already_going: 'it is already being reviewed',
  same_head: 'it was already reviewed at this commit',
};

const QUEUED_AS = {
  follow: 'follows the review already going',
  behind: 'behind the running one',
  replace: 'in place of the running one, which reads older commits',
} as const;

// What a decision says in the trace: [the step's title, what came of it]; a refusal says why in its title.
export function describe(d: Decision): [string, string] {
  if (d.kind === 'go') return ['Queued', 'taken in turn'];
  if (d.kind === 'queue') return ['Queued', QUEUED_AS[d.mode]];
  if (d.kind === 'hold') return ['Held', waitWords(d.why, d.until)];
  const merged = d.why === 'pr_closed' && d.text.includes('merged');
  return [`Refused: ${merged ? 'the PR is merged' : REFUSED_BECAUSE[d.why]}`, ''];
}

export function gate(r: GateRequest, f: GateFacts): Decision {
  // off turns down a colleague's ask (the owner's approval aside) and the hub's Review button; the owner's own ask in chat runs
  if ((r.by || r.source === 'hub') && !r.approvedBy && !f.reviewsOn) return refuse('reviews_off', OFF);
  if (r.by && !f.isAuthor && f.paused) return refuse('author_paused', pausedText(f.id));
  if (f.app === 'none') return refuse('no_app', noAppText());
  if (typeof f.app === 'object') {
    if ('notInstalled' in f.app) {
      return refuse(
        'no_installation',
        `I can't see ${f.id.split('#')[0]}: the GitHub App is not installed on ${f.app.notInstalled}`,
      );
    }
    return refuse('github_unreachable', `GitHub did not answer (${f.app.unreachable})`);
  }
  if (f.going === 'queued' || f.going === 'running') {
    return r.by ? { kind: 'queue', mode: 'follow' } : refuse('already_going', `${f.id} is already being reviewed`);
  }
  if (f.going === 'running_older') return { kind: 'queue', mode: replaceable(f.running) ? 'replace' : 'behind' };
  // only a Docket hand-over keeps an earlier review of the same head; chat and the hub review again when asked
  if (r.source === 'docket' && f.reviewedAtHead) {
    return refuse('same_head', `${f.id} was already reviewed at its current commit`);
  }
  if (f.prState && f.prState !== 'open') return refuse('pr_closed', `the PR is ${f.prState}: nothing to review`);
  const s = f.start;
  if (!s) return { kind: 'go' };
  if (!s.agentUp) return hold('agent_restart', AGENT_WAIT_MS);
  if (s.earlierRunning) return hold('earlier_review', SLOT_LOOK_MS);
  // a review started now would hit the limit too: it sleeps until it resets, looking again every LIMIT_LOOK_MS
  if (s.limitedUntil) {
    return hold('limit', Math.min(Math.max(s.limitedUntil - s.now, SLOT_LOOK_MS), LIMIT_LOOK_MS), s.limitedUntil);
  }
  if (s.signedOut) return hold('sign_in', SLOT_LOOK_MS);
  if (s.slotsFull) return hold('slot', SLOT_LOOK_MS);
  return { kind: 'go' };
}
