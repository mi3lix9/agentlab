// PR watch: the owner tags their companion (or T3, or the hub) to follow one pull request all the way to production
// and validate it there: did it do what it said (its claims), and did it break anything (new problems on what it
// touched). The agent maps the PR's claims and how production shows them once, then checks them on a schedule in a
// read-only chat on its cheapest model, and wakes its own model only when a claim isn't working or something new
// broke. The agent's Accounts app owns every watch; companions start them (bridge, their own key) and carry the notices
// of watches started from a chat; the hub shows them all (owner routes, the Accounts key). States are the machines'
// (apps/backend/src/features/watches/*.machine.ts): the hub and the notices read them, never infer them.
import { z } from 'zod';
import { EpochMs } from './hub-parts.ts';
import { call, Done } from './rpc.ts';
import { MAX_EXTEND_HOURS, MAX_HOURS, MIN_HOURS, WATCH_STATES } from './watch-rules.ts';

export {
  MAX_EXTEND_HOURS,
  MAX_HOURS,
  MIN_HOURS,
  WATCH_OVER,
  WATCH_STATES,
  watchOver,
  type WatchState,
} from './watch-rules.ts';

// confirm: the watch asks the owner before its checks read a connector they didn't allow for this repository before,
// or before code calls a release tool not marked read-only (it could change data)
export const NEEDS = ['signin', 'connect', 'confirm', 'no_signal', 'error'] as const;
export type NeedKind = (typeof NEEDS)[number];

// What the PR says it does, checked in production: faster, a feature (its path is used and works), a fix (its error
// goes away).
export const CLAIM_KINDS = ['performance', 'feature', 'fix'] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];
export const CLAIM_STATES = [
  'proposed',
  'watching',
  'confirmed',
  'not_confirmed',
  'failing',
  'not_observable',
  'set_aside',
] as const;
export type ClaimState = (typeof CLAIM_STATES)[number];

// One check's judgment of a claim: production shows it working, not working, or can't tell.
export const CHECK_VERDICTS = ['working', 'not_working', 'unclear'] as const;
export type CheckVerdict = (typeof CHECK_VERDICTS)[number];

// A link a check gave for what it saw (an issue, a query): https only.
export const Evidence = z.object({ label: z.string().max(120), url: z.string().max(2000) });
export type Evidence = z.infer<typeof Evidence>;

// The answer at the end: every claim confirmed and nothing new broke; some claims not seen or not confirmed; a claim
// failed or something broke.
export const VERDICTS = ['verified', 'partly', 'failed'] as const;
export type Verdict = (typeof VERDICTS)[number];

export const SIGNIN_STATES = ['not_connected', 'ok', 'refreshing', 'expired', 'needs_signin'] as const;
export type SigninState = (typeof SIGNIN_STATES)[number];

export const FIX_STATES = [
  'triage',
  'drafting',
  'pr_open',
  'reviewed',
  'waiting_owner',
  'changes_asked', // a colleague's PR the review wants changed: no Merge is offered, the owner reads the findings
  'merging', // the owner's Merge, held 6 s for an Undo
  'merge_running', // GitHub is merging it: too late for an Undo
  'merged',
  'released', // a colleague's merged PR is in production: the checks look for the issue to stop
  'confirmed', // a check after its release no longer saw the issue
  'dismissed',
  'declined',
  'failed',
] as const;
export type FixState = (typeof FIX_STATES)[number];

const Repo = z.string().regex(/^[\w.-]+\/[\w.-]+$/);

// Where a watch was asked for: its notices go there (an answer stays where it was asked); one asked from T3 or the hub has none, and its notices go to the owner's own chat.
export const Called = z.object({
  companion: z.string().min(1), // the companion bot's container name
  app: z.string().min(1), // its chat app
  channel: z.string().min(1),
  thread: z.string().nullable(),
});
export type Called = z.infer<typeof Called>;

export const WatchLog = z.object({
  at: EpochMs,
  by: z.string(),
  what: z.string(),
});
export type WatchLog = z.infer<typeof WatchLog>;

export const NOTICE_KINDS = ['started', 'released', 'severe', 'hit', 'claim', 'fix', 'needs', 'summary'] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

// How a notice reads at a glance: a chat app shows each with an emoji and a colour of its own.
export const NOTICE_TONES = [
  'watch',
  'live',
  'good',
  'bad',
  'alarm',
  'warn',
  'look',
  'fix',
  'wait',
  'ask',
  'stop',
] as const;
export type NoticeTone = (typeof NOTICE_TONES)[number];
export const TONE_OF: Record<NoticeKind, NoticeTone> = {
  started: 'watch',
  released: 'live',
  severe: 'alarm',
  hit: 'warn',
  claim: 'bad',
  fix: 'fix',
  needs: 'ask',
  summary: 'stop',
};

// What the owner may decide from a chat app (anything else is the hub's): a notice's buttons, and the Undo a companion
// shows on its own reply to a Merge.
export const BUTTON_ACTIONS = ['merge', 'undo', 'decline', 'confirm', 'stop'] as const;
export const NoticeButton = z.object({
  action: z.enum(BUTTON_ACTIONS),
  label: z.string(),
  hit: z.string().default(''), // a fix's hit, for merge and decline
  seen: z.string().default(''), // what an Allow or Merge shows, for its value (approval.ts buttonOf)
});
export type NoticeButton = z.infer<typeof NoticeButton>;

// What the PR's author hears of it, in their own chat: the same, without what only the owner can open or decide.
export const NoticeAuthor = z.object({ login: z.string(), text: z.string() });
export type NoticeAuthor = z.infer<typeof NoticeAuthor>;

// Short text ('': only its author hears it) with checked links only: a claim's or problem's words made plain; never log lines or payloads.
export const Notice = z.object({
  id: z.string(),
  watch: z.string(),
  kind: z.enum(NOTICE_KINDS),
  tone: z.enum(NOTICE_TONES),
  text: z.string(),
  pr: z.object({ title: z.string(), url: z.string(), repo: z.string(), number: z.number().int() }), // its title made plain
  hub: z.string(), // the watch's card on the hub, a link for the owner only ('' unknown)
  called: Called.nullable(), // null: the owner's own chat
  buttons: z.array(NoticeButton),
  author: NoticeAuthor.nullable().default(null),
});
export type Notice = z.infer<typeof Notice>;

export const StartInput = z.object({
  pr: z.string().min(1).max(300), // a PR link, or owner/repo#123
  hours: z.number().min(MIN_HOURS).max(MAX_HOURS).optional(), // the repository's setting, else 4
  called: Called.optional(),
  by: z.string().max(120).default(''),
});

export const Started = z.object({
  id: z.string(),
  repo: Repo,
  number: z.number().int(),
  hours: z.number(),
  again: z.boolean(), // a watch of this PR was already going: that one
});

// Several PRs started together: one plan sheet for all of them, one signed Allow over the connectors their checks read.
export const StartManyInput = StartInput.omit({ pr: true }).extend({
  prs: z.array(z.string().min(1).max(300)).min(2),
});

export const StartedMany = z.object({
  batch: z.string(),
  started: z.array(Started),
  // a PR left out without holding the rest (closed, unreadable, past what an agent runs at once), and why
  left: z.array(z.object({ pr: z.string(), why: z.string() })),
});

// confirm, merge and undo carry the owner's signed approval (approval.ts): the hub's, or their channels service's for
// a button they pressed; without one they are refused, whoever sends them
const Signed = z.string().max(2000).default('');

export const ActInput = z.discriminatedUnion('action', [
  // `all`: every PR of its batch still going, not only this one
  z.object({ id: z.string(), action: z.literal('stop'), all: z.boolean().optional(), by: z.string().default('') }),
  z.object({
    id: z.string(),
    action: z.literal('extend'),
    hours: z.number().min(0.5).max(MAX_EXTEND_HOURS),
    by: z.string().default(''),
  }),
  // a claim that can never be seen from production, left out of what the watch waits for (`undo`: put back)
  z.object({
    id: z.string(),
    action: z.literal('aside'),
    claim: z.string(),
    undo: z.boolean().optional(),
    by: z.string().default(''),
  }),
  z.object({ id: z.string(), action: z.literal('check'), by: z.string().default('') }),
  z.object({ id: z.string(), action: z.literal('confirm'), by: z.string().default(''), approval: Signed }),
  z.object({
    id: z.string(),
    action: z.literal('answer'),
    text: z.string().min(1).max(2000),
    by: z.string().default(''),
  }),
  z.object({ id: z.string(), action: z.literal('retry'), by: z.string().default('') }),
  z.object({
    id: z.string(),
    action: z.literal('merge'),
    hit: z.string(),
    by: z.string().default(''),
    approval: Signed,
  }),
  // within 6 s of merge
  z.object({
    id: z.string(),
    action: z.literal('undo'),
    hit: z.string(),
    by: z.string().default(''),
    approval: Signed,
  }),
  z.object({ id: z.string(), action: z.literal('decline'), hit: z.string(), by: z.string().default('') }),
]);
export type ActInput = z.infer<typeof ActInput>;

export const ClaimView = z.object({
  id: z.string(),
  kind: z.enum(CLAIM_KINDS),
  text: z.string(), // the claim in words: "speeds up the board query"
  how: z.string(), // how a check sees it in production: the connector, the query or dashboard
  state: z.enum(CLAIM_STATES),
  waiting: z.boolean(), // not observable yet: no traffic has shown it, and a check keeps looking until it does
  setAside: z.enum(['', 'owner', 'unconfirmable']), // who set it aside: the owner, or the watch (no data source can show it)
  verdict: z.enum(CHECK_VERDICTS).or(z.literal('')), // the last check's judgment, '' before the first
  checkedAt: EpochMs, // epoch ms of that check, 0 before the first
  detail: z.string(), // why, in the check's words: "DrizzleQueryError on gift_cards.balance since 14:05"
  evidence: z.array(Evidence),
  report: z.string(), // the model's look into a claim not confirmed: why, and a follow-up when there's a clear one
});
export type ClaimView = z.infer<typeof ClaimView>;

export const FixPr = z.object({ repo: Repo, number: z.number().int(), url: z.string() });

export const HitView = z.object({
  id: z.string(),
  claim: z.string(), // the claim whose failure it is, '' for something new that broke
  isNew: z.boolean(), // never seen before release (a new error), not only more of it
  title: z.string(),
  why: z.string(), // what the check saw, in its words
  severe: z.boolean(),
  evidence: z.array(Evidence),
  models: z.object({ triage: z.string(), fix: z.string() }), // the model its triage and its fix ran on, '' not yet
  first: EpochMs,
  last: EpochMs,
  fix: z
    .object({
      state: z.enum(FIX_STATES),
      verdict: z.enum(['', 'ours', 'not_ours', 'noise']), // triage's call, '' before it (or when the watch stopped first)
      summary: z.string(),
      pr: FixPr.nullable(),
      review: z.enum(['', 'approve', 'changes', 'none']),
      reviewUrl: z.string(),
      why: z.string(),
      sha: z.string(), // the reviewed commit: the only one a Merge merges, and what its approval is signed with
      adopted: z.object({ by: z.string(), title: z.string() }).nullable(), // a colleague's PR the watch took as the fix
      findings: z.string(), // what the review of an adopted PR found ('' for the watch's own fix)
    })
    .nullable(),
});
export type HitView = z.infer<typeof HitView>;

// The PRs started together, as one of them shows the plan sheet they share: who is in it, who is still being read, who
// was left out and why. Null for a watch started alone.
export const BatchView = z.object({
  id: z.string(),
  // the members whose plan waits on the one Allow, each with what it reads, oldest first
  pending: z.array(
    z.object({
      id: z.string(),
      number: z.number().int(),
      repo: Repo,
      title: z.string(),
      reads: z.array(z.string()),
      tools: z.record(z.string(), z.array(z.string())), // the read tools of each, by name: what the Allow covers
      asks: z.array(z.object({ server: z.string(), tool: z.string(), args: z.string() })),
    }),
  ),
  waiting: z.number().int(), // members still being explored: the sheet is complete when they are through
  left: z.array(z.object({ id: z.string(), number: z.number().int(), title: z.string(), why: z.string() })),
  ready: z.boolean(), // the sheet can be allowed
  lead: z.boolean(), // this is the member that carries the sheet's one ask (Needs you counts it once)
});
export type BatchView = z.infer<typeof BatchView>;

export const WatchView = z.object({
  id: z.string(),
  repo: Repo,
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  by: z.string(),
  batch: BatchView.nullable(),
  app: z.string(), // the chat app it was asked from, '' for T3 or the hub
  state: z.enum(WATCH_STATES),
  need: z.object({ kind: z.enum(NEEDS), server: z.string(), detail: z.string() }).nullable(),
  hours: z.number(),
  created: EpochMs,
  // the PR's way to production: when each stage was reached (epoch ms, 0 not yet), and before the merge its review and CI
  pr: z.object({
    openedAt: EpochMs,
    mergedAt: EpochMs,
    review: z.enum(['', 'pending', 'approved', 'changes']),
    checks: z.enum(['', 'pending', 'passing', 'failing']),
  }),
  releasedAt: EpochMs,
  endsAt: EpochMs,
  limitUntil: EpochMs, // the reset of the last usage limit that held it, 0 if none (its window was moved out by the wait)
  rollbackAt: EpochMs,
  why: z.string(), // why it is done, stopped or expired
  thread: z.string(), // its T3 chat: the exploration, triage and the fix
  models: z.object({ explore: z.string(), look: z.string() }), // the model its exploration and its looks ran on
  release: z.string(), // how it knows the PR is live, in words: "a GitHub deployment to production succeeds"
  // what its checks read (each connector with its read tools by name, the ones an Allow covers) and what else they
  // watch for that could break
  plan: z.object({
    reads: z.array(z.string()),
    tools: z.record(z.string(), z.array(z.string())),
    watchFor: z.array(z.object({ title: z.string(), how: z.string() })),
  }),
  // the release tool its confirm asks for when it isn't marked read-only, with the exact arguments code would send it
  asks: z.array(z.object({ server: z.string(), tool: z.string(), args: z.string() })),
  seen: z.string(), // the hash of the reads and calls its confirm shows, which an Allow is signed with (approval.ts)
  claims: z.array(ClaimView),
  verdict: z.enum(VERDICTS).or(z.literal('')), // once it is done
  hits: z.array(HitView),
  // its scheduled checks: the read-only T3 chat they run in now, its model, and how they went
  checks: z.object({
    thread: z.string(),
    model: z.string(),
    last: EpochMs, // epoch ms of the last check that came back, 0 before the first
    count: z.number(), // checks that came back
    missed: z.number(), // checks that didn't (no answer in time, or it asked for a shell or file tool)
    note: z.string(), // why the last one didn't come back, or what it couldn't read
    every: z.number(), // ms between its checks now, 0 before the release
    // the latest checks, oldest first: what each said (claims by verdict, new problems) or why it didn't come back
    runs: z.array(
      z.object({
        at: EpochMs,
        state: z.enum(['running', 'done', 'missed']),
        why: z.string(),
        working: z.number(),
        notWorking: z.number(),
        unclear: z.number(),
        broke: z.number(),
      }),
    ),
  }),
  signins: z.array(z.object({ server: z.string(), state: z.enum(SIGNIN_STATES), why: z.string() })),
  next: z.object({ check: EpochMs.nullable(), release: EpochMs.nullable() }), // its jobs' next runs, epoch ms
  budget: z.object({ wakes: z.number() }), // triages run
  noSignal: z.array(z.string()),
  summary: z.string(),
  log: z.array(WatchLog),
});
export type WatchView = z.infer<typeof WatchView>;

// The one check all the agent's running watches share (decision 22): a single chat on the quick tier that each turn
// covers every watch due, answering a part for each. Null chat fields before its first turn.
export const GroupView = z.object({
  running: z.array(z.string()), // the watches under it, oldest first
  thread: z.string(), // the chat now
  model: z.string(),
  turns: z.number().int(), // turns the chat has had; past a limit it is replaced
  last: EpochMs, // epoch ms of the last turn, 0 before the first
  next: EpochMs.nullable(), // epoch ms of the next one: the soonest any running watch is due
  covered: z.array(z.string()), // the watches the last turn covered
});
export type GroupView = z.infer<typeof GroupView>;

// What a companion asks (the bridge, its own key): a watch started for the owner, the notices waiting for it, and the
// owner's button presses it relays.
export const watchBridge = {
  start: call({ method: 'POST', path: '/api/watch/start', input: StartInput, output: Started }),
  startMany: call({ method: 'POST', path: '/api/watch/start-many', input: StartManyInput, output: StartedMany }),
  notices: call({
    method: 'GET',
    path: '/api/watch/notices',
    input: z.object({}),
    output: z.object({ items: z.array(Notice) }),
  }),
  taken: call({ method: 'POST', path: '/api/watch/notices/taken', input: z.object({ id: z.string() }), output: Done }),
  act: call({ method: 'POST', path: '/api/watch/act', input: ActInput, output: z.object({ message: z.string() }) }),
} as const;

// What the hub and the agent's `watch` command ask (the Accounts key).
export const watchOwner = {
  list: call({
    method: 'GET',
    path: '/api/watches',
    input: z.object({}),
    output: z.object({
      watches: z.array(WatchView),
      connectors: z.array(z.string()),
      group: GroupView,
      repoHours: z.record(z.string(), z.number()), // each repository's own watch window, "owner/repo" to hours
    }),
  }),
  // how many asks the owner has waiting (a watch's need, a fix to merge), the hub's Needs you number: counts only
  needs: call({
    method: 'GET',
    path: '/api/watches/needs',
    input: z.object({}),
    output: z.object({ asks: z.number().int() }),
  }),
  start: call({ method: 'POST', path: '/api/watches/start', input: StartInput, output: Started }),
  startMany: call({ method: 'POST', path: '/api/watches/start-many', input: StartManyInput, output: StartedMany }),
  // confirm only from the hub: an agent's own chats can't approve a watch's plan (routes.ts)
  act: call({ method: 'POST', path: '/api/watches/act', input: ActInput, output: z.object({ message: z.string() }) }),
} as const;
