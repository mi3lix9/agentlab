// Hub -> web app: a companion's pages (GET /api/companions/:name and its cases, tasks, routing, secrets), read from
// the companion's database and config. The states are the companion's own (@agentlab/platform/companion), never inferred.
import {
  DECISION_KINDS,
  DECISION_STATES,
  FILE_STATES,
  ITEM_KINDS,
  ITEM_STATES,
  PHASES,
  ROUTE_BY,
} from './companion-model.ts';
import { CONVERSATION_PHASES, KINDS as CONVERSATION_KINDS } from './conversation-rules.ts';
import { SENT_SOURCES } from './sent-rules.ts';
import { tierOfStored, TIERS } from './models.ts';
import { DOS, FROMS, KINDS, WORKS } from './policy.ts';
import { z } from 'zod';
import { ChannelState, WhatsappLink } from './channels.ts';
import { ChatAppId, Event, EpochMs } from './hub-parts.ts';

export { ChannelState, WhatsappLink };

export const CompanionState = z.enum(['live', 'disconnected', 'offline', 'unconfigured']);
export type CompanionState = z.infer<typeof CompanionState>;

// paused: stopped by a usage limit; T3 resumes it when the limit resets
export const TaskStatus = z.enum(['working', 'waiting', 'paused', 'done', 'failed', 'stopped']);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const Phase = z.enum(PHASES);
export type Phase = z.infer<typeof Phase>;
export const ItemState = z.enum(ITEM_STATES);
export type ItemState = z.infer<typeof ItemState>;
export const RouteBy = z.enum(ROUTE_BY);
export type RouteBy = z.infer<typeof RouteBy>;

// Where a task's T3 chat started and why.
export const Route = z.object({ project: z.string(), by: RouteBy, why: z.string() });
export type Route = z.infer<typeof Route>;

// A file on an outgoing message: ready to go, held back by the gate, sent, failed (the upload), or withheld (its
// message never went); note says why.
export const Attachment = z.object({ name: z.string(), state: z.enum(FILE_STATES), note: z.string() });
export type Attachment = z.infer<typeof Attachment>;

// One entry of a task's ledger: every message in and out and everything waiting on the owner.
export const CaseItem = z.object({
  seq: z.number(),
  // in: to the companion; final: the agent's last word of a turn; message: one it sent or wants to send
  kind: z.enum(ITEM_KINDS),
  state: ItemState,
  at: EpochMs,
  // colleague | requester | owner | thread | channel | people (messages); case | thread (final)
  to: z.string().optional(),
  label: z.string().optional(), // who it is from (in) or for (out), as people read it: "Sara", "#incidents"
  text: z.string().optional(),
  files: z.array(z.string()).optional(),
  private: z.boolean().optional(), // between the owner and the companion only
  note: z.string().optional(), // why it was refused or failed, or what replaced it
  action: z.string().optional(),
  details: z.string().optional(),
  side: z.boolean().optional(), // a side answer (status? / btw): no turn, the chat was not messaged
  question: z.boolean().optional(),
  where: z.string().optional(),
  app: ChatAppId.optional(), // the chat app a message to people went to, when it was not the task's own
  attachments: z.array(Attachment).optional(), // an outgoing message's files, each in its own state
  history: z.array(z.tuple([ItemState, EpochMs])),
});
export type CaseItem = z.infer<typeof CaseItem>;

// One message of a case's thread as it stands in its chat app.
export const ConversationLine = z.object({
  ts: z.string(),
  who: z.string(),
  kind: z.enum(['person', 'owner', 'companion', 'app']),
  avatar: z.string(),
  app: ChatAppId,
  where: z.string(),
  text: z.string(),
  files: z.array(z.string()),
  state: z.enum(['said', 'edited', 'deleted']),
  link: z.string(),
  side: z.enum(['thread', 'private']).optional(), // missing on lines saved before there was one
  markup: z.enum(['markdown', 'slack']).optional(), // missing on lines saved before
  at: EpochMs,
});
export type ConversationLine = z.infer<typeof ConversationLine>;

// Whether a conversation can be asked to do something: yes, or no with why (shown when the action is refused anyway).
export const Verdict = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), reason: z.string() }),
]);
export type Verdict = z.infer<typeof Verdict>;

// What the hub may offer for a conversation: it shows an action only when its verdict is yes.
export const Capabilities = z.object({ copyAgain: Verdict, stop: Verdict });
export type Capabilities = z.infer<typeof Capabilities>;

// One step of a review's timeline (conversations' trace): `at` is null for a step that should be there and is not recorded.
export const TraceLine = z.object({
  at: EpochMs.nullable(),
  actor: z.string(),
  step: z.string(),
  title: z.string(),
  outcome: z.string(),
  link: z.string(),
  ok: z.boolean(),
  recorded: z.boolean(),
  to: z.string().optional(), // the case of the other review a re-review links to
});
export type TraceLine = z.infer<typeof TraceLine>;

export const Task = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.enum(['task', 'errand', 'review']),
  requester: z.string(),
  // the audit: who started it ('' = the owner), how ("in #general", "from the hub"...), who approved it first
  startedBy: z.string().optional(),
  via: z.string().optional(),
  where: z.string().optional(), // where they asked ('#ask-tech', 'a DM'; '' unknown)
  app: ChatAppId.optional(), // the chat app its thread is in (what its messages are on unless an item says otherwise)
  approvedBy: z.string().optional(),
  status: TaskStatus,
  waiting: z.string(), // what it waits on; 'signin' while paused for the agent's sign-in
  outcome: z.string(),
  startedAt: EpochMs,
  endedAt: EpochMs.nullable(),
  resumesAt: EpochMs.nullable().optional(), // while paused
  slack: z.string(), // the message link in its chat app, whatever the app
  t3: z.string(),
  poll: z.string().nullable(),
  // who the conversation is with: the owner, a colleague they let use the companion, or someone they ran an errand for
  party: z.enum(['owner', 'colleague', 'errand']),
  phase: z.union([Phase, z.literal('')]),
  caseLink: z.string(), // the owner's private thread with the companion about this case ('' for their own tasks)
  items: z.array(CaseItem), // the ledger, oldest first
  route: Route.nullable(), // null from a companion too old to say
  copied: z.string(), // '81/144': messages copied into the owner's DM copy of the case; '' outside cases
  clearing: z.string(), // '700/8685': an old copy thread being deleted after the case was copied again; '' when none
  summary: z.string(), // a long case, summarized by the agent's quick model ('' until the thread is long enough)
  conversation: z.array(ConversationLine), // the case's thread as it stands in its chat app ([] outside cases)
  capabilities: Capabilities, // what it can be asked to do (conversations feature)
  view: z.object({ kind: z.enum(CONVERSATION_KINDS), phase: z.enum(CONVERSATION_PHASES) }), // what it is and where it stands
  needs_you: z.boolean(), // it waits on the owner, stalled, failed lately or has a message that did not go (conversations' needsYou)
  source: z.string().optional(), // the link to the message that started it ('' when none)
  did: z.array(z.string()).optional(), // what a team look or a digest did, a line each: the messages it sent
  brief: z.boolean().optional(), // an older closed task: only its last item, no conversation
  trace: z.array(TraceLine).optional(), // a review's timeline, on its own case screen
  chat: z.array(TraceLine).optional(), // when its T3 chat was settled or made active, and why (any case)
});
export type Task = z.infer<typeof Task>;

export const Poll = z.object({
  id: z.string(),
  task: z.string(),
  open: z.boolean(),
  closes: EpochMs,
  closed: EpochMs.nullable(),
  question: z.string(),
  channel: z.string(),
  link: z.string(),
  multiple: z.boolean(),
  options: z.array(
    z.object({
      label: z.string(),
      votes: z.number(),
      voters: z.array(z.object({ name: z.string(), avatar: z.string() })),
    }),
  ),
});
export type Poll = z.infer<typeof Poll>;

export const SettingGroup = z.enum(['who', 'reviews', 'posts', 'vacation', 'advanced']);
export type SettingGroup = z.infer<typeof SettingGroup>;

export const SettingField = z.object({
  key: z.string(),
  label: z.string(),
  help: z.string().optional(),
  type: z.enum(['choice', 'bool', 'text', 'people', 'links', 'places']),
  source: z.enum(['channels', 'github_people', 'github_repos']).optional(), // a text's picker, instead of a box
  options: z
    .array(
      z.object({ value: z.string(), label: z.string(), help: z.string().optional(), avatar: z.string().optional() }),
    )
    .optional(),
  when: z.record(z.string(), z.array(z.string())).optional(), // shown only while each named setting has one of these
  default: z.unknown().optional(),
  value: z.unknown(),
  group: SettingGroup.optional(), // a companion older than groups sends none (shown under Advanced)
  app_of: z.record(z.string(), ChatAppId).optional(), // a people setting's: each person's chat app, '' for none
});
export type SettingField = z.infer<typeof SettingField>;

// Something waiting for the owner's yes or no, or how a hub answer turned out: deciding, the hub answered and the
// companion is acting; stale, decided in the chat app, replaced or withdrawn first; failed, acting on it failed.
export const Decision = z.object({
  id: z.string(),
  kind: z.enum(DECISION_KINDS),
  state: z.enum(DECISION_STATES),
  at: EpochMs,
  title: z.string(),
  body: z.string(), // Markdown
  who: z.string(),
  task: z.string(), // its task's id ('' for a request or a draft)
  yes: z.string(),
  no: z.string(),
  result: z.string(),
  change: z.boolean().optional(), // it takes a one-line "change it" instruction
  avatar: z.string().optional(), // in the inbox: who it is for or from, their picture in the chat app ('' when none)
});
export type Decision = z.infer<typeof Decision>;

// Whether the companion is reaching its chat apps and the agent.
export const CompanionHealth = z.object({
  connected: z.boolean().optional(), // to all its chat apps
  down: z.array(z.string()), // the chat apps it can't reach
  workspace: z.string(),
  channels: z.number(),
  people: z.number(),
  agentUp: z.boolean().nullable().optional(), // null: a companion too old to say
});
export type CompanionHealth = z.infer<typeof CompanionHealth>;

// A feature of one channel, with the owner's choice.
export const ChannelFeature = z.object({
  key: z.string(),
  label: z.string(),
  help: z.string(),
  type: z.string(),
  value: z.unknown(),
});
export type ChannelFeature = z.infer<typeof ChannelFeature>;

// A chat app a companion runs on; connected is null until the bot says.
export const CompanionApp = z.object({
  id: ChatAppId,
  name: z.string(),
  connected: z.boolean().nullable(),
  state: ChannelState,
  detail: z.string(), // why it is down, connecting or waiting ('' when all is well)
  since: EpochMs.nullable(), // when it entered that state
  link: z.string(), // the bot's own address (https://t.me/<bot>, the Slack workspace), or ''
  home: z.boolean(), // where what belongs to no conversation reaches the owner
  paused: z.boolean(),
  features: z.array(ChannelFeature), // what its app can do that the owner turns on or off
});
export type CompanionApp = z.infer<typeof CompanionApp>;

// --- routing: where notices go, and the rules (the notice policy, policy.ts) -----------------------------------------

export const NoticeKind = z.enum(KINDS);
export type NoticeKind = z.infer<typeof NoticeKind>;
export const Work = z.enum(WORKS);
export type Work = z.infer<typeof Work>;

// When a rule applies: every part given must hold.
export const Match = z.object({
  came_in_on: ChatAppId.optional(),
  work: z.array(Work).optional(),
  by: z.enum(FROMS).optional(),
  project: z.string().optional(),
  words: z.array(z.string()).optional(),
});
export type Match = z.infer<typeof Match>;

export const RuleAction = z.discriminatedUnion('do', [
  z.object({ do: z.literal('notify'), to: z.string() }),
  z.object({ do: z.literal('instructions'), text: z.string() }),
  z.object({ do: z.literal('approval') }),
  z.object({ do: z.literal('post'), channel: z.string() }),
]);
export type RuleAction = z.infer<typeof RuleAction>;

export const Rule = z.object({
  id: z.string(),
  position: z.number(),
  enabled: z.boolean(),
  match: Match,
  action: RuleAction,
  note: z.string(),
});
export type Rule = z.infer<typeof Rule>;

// Where its notices go (GET /api/companions/:name/routing).
export const Routing = z.object({
  notices: z.record(NoticeKind, z.string()), // 'origin' (where the work started), 'home' or an app id
  rules: z.array(Rule), // in order: the first that matches decides
  broken: z.array(z.object({ id: z.string(), note: z.string(), why: z.string() })), // saved rules left out, and why
  apps: z.array(ChatAppId),
  home: ChatAppId,
});
export type Routing = z.infer<typeof Routing>;

// The owner's standing instructions: 'companion' (everywhere) and each app's; '' where none are set.
export const Instructions = z.object({ instructions: z.record(z.string(), z.string()) });
export type Instructions = z.infer<typeof Instructions>;

// Where one kind of notice goes in a dry run.
export const Where = z.object({
  to: ChatAppId,
  origin: z.boolean(), // where the work started
  why: z.string(), // 'rule "<note>"' | 'rule <n>' | 'kind <kind>' | 'fallback: <app> is not reachable'
});
export type Where = z.infer<typeof Where>;

// A dry run's answer (POST …/routing/try): its kind's place, every kind's, and the rule that decides each kind of action
// ('' for the rule tried unsaved, null for none).
export const RoutingTry = Where.extend({
  notices: z.record(NoticeKind, Where),
  first: z.record(z.enum(DOS), z.string().nullable()),
});
export type RoutingTry = z.infer<typeof RoutingTry>;

// --- pull requests -----------------------------------------------------------------------------------------------

export const GithubPerson = z.object({ login: z.string(), avatar: z.string() });
export type GithubPerson = z.infer<typeof GithubPerson>;

export const Ci = z.enum(['passing', 'failing', 'running', '']);
export type Ci = z.infer<typeof Ci>;
// Where a PR stands, one answer each: what the filter counts and narrows by.
export const PullOutcome = z.enum(['blocking', 'findings', 'clean', 'reviewing', 'failed', 'unreviewed', 'draft']);
export type PullOutcome = z.infer<typeof PullOutcome>;

// How a review was sized: lanes 0 is one pass without child threads.
export const ReviewPlan = z.object({
  complexity: z.enum(['trivial', 'small', 'medium', 'large']),
  risk: z.boolean(),
  guard: z.boolean(), // security, secrets, data loss or shared-state concurrency: the deep tier runs the correctness lanes
  // a review stored before tiers names its models by Claude's names: each reads as its tier
  sized: z.preprocess(tierOfStored, z.enum([...TIERS, 'none', 'fixed'])), // none: no model could size it; fixed: the owner's tier
  reviewer: z.preprocess(tierOfStored, z.enum(['standard', 'deep'])),
  mode: z.literal('orchestrator').optional(), // the deep lead delegating down; absent: the ladder
  advised: z.number().optional(), // questions the lead put to the advisor (orchestrator: the top model)
  escalations: z.array(z.string()).optional(), // each climb to deep or the top model: "lane b asked Deep: too subtle"
  lanes: z.number(),
  models: z.string(), // "lead lowest · Quick/lowest context · lanes Quick/lowest c, Standard/lowest a d · Standard/lowest verify"
});
export type ReviewPlan = z.infer<typeof ReviewPlan>;

// A finished review in brief; GitHub keeps the full text.
export const ReviewDetail = z.object({
  findings: z.array(
    z.object({
      title: z.string(),
      severity: z.enum(['blocking', 'non-blocking']),
      lane: z.string(),
      path: z.string(),
      line: z.number().nullable(),
      start_line: z.number().nullable(),
      body: z.string(),
      link: z.string(),
      excerpt: z.string().optional(), // the diff lines it sits on; reviews from before have none
    }),
  ),
  qa: z.object({ verdict: z.string(), text: z.string(), url: z.string() }),
  review_url: z.string(),
});
export type ReviewDetail = z.infer<typeof ReviewDetail>;

export const PullReview = z.object({
  status: z.union([TaskStatus, z.literal('queued')]),
  outcome: z.string(),
  task: z.string(),
  head: z.string(), // the commit it reviewed
  at: z.string(),
  url: z.string().optional(),
  t3: z.string().optional(),
  slack: z.string().optional(),
  // open: earlier findings that still stand; open_blocking: how many of those block
  counts: z
    .object({
      findings: z.number(),
      blocking: z.number(),
      open: z.number(),
      open_blocking: z.number(),
      qa: z.string(),
    })
    .nullable()
    .optional(),
  run: z.object({ n: z.number(), of: z.number(), done: z.boolean() }).optional(), // its place in the batch now
  resumes_at: EpochMs.nullable().optional(), // while paused
  signin: z.boolean().optional(), // paused until the agent's sign-in works again, not for a usage limit
  wait: z.object({ why: z.string(), since: EpochMs, until: EpochMs.optional() }).optional(), // while it waits: why, since when, and until when it is known to
  job: z.string().optional(), // the request that asked for it: its trace's key until its task exists
  detail: ReviewDetail.optional(), // only once the review is done
  plan: ReviewPlan.optional(), // none for a review of an agent that is not on Claude
});
export type PullReview = z.infer<typeof PullReview>;

export const Pull = z.object({
  id: z.string(), // owner/repo#123
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  draft: z.boolean(),
  author: z.string(),
  avatar: z.string(),
  labels: z.array(z.object({ name: z.string(), color: z.string() })),
  additions: z.number(),
  deletions: z.number(),
  created: z.string(),
  updated: z.string(),
  head: z.string(),
  ci: Ci,
  review: PullReview.nullable(),
  outcome: PullOutcome,
});
export type Pull = z.infer<typeof Pull>;

export const Pulls = z.object({
  // people: who can work on the repos the App sees
  github: z.object({
    ready: z.boolean(),
    bot: z.string(),
    accounts: z.array(z.string()),
    at: EpochMs,
    error: z.string(),
    people: z.array(GithubPerson).optional(),
    repos: z.array(z.string()).optional(),
  }),
  me: z.string(), // the owner's GitHub username
  items: z.array(Pull),
});
export type Pulls = z.infer<typeof Pulls>;

// --- the companion's page ------------------------------------------------------------------------------------------

// A channel of its chat app the companion can post in.
export const Channel = z.object({
  id: z.string(),
  name: z.string(),
  member: z.boolean(), // the companion can post there
  app: ChatAppId.optional(), // a companion older than it doesn't say
});
export type Channel = z.infer<typeof Channel>;

// A channel of the channels service the companion listens on.
export const ListensOn = z.object({
  id: z.string(),
  app: z.string(),
  label: z.string(),
  name: z.string(),
  default: z.boolean(),
  words: z.array(z.string()),
});
export type ListensOn = z.infer<typeof ListensOn>;

// The pictures the chat app has (avatar URLs, '' where none): people by name, the companion's own icon, the owner's.
export const Faces = z.object({ people: z.record(z.string(), z.string()), companion: z.string(), owner: z.string() });
export type Faces = z.infer<typeof Faces>;

// How many cases each filter has, counted in the companion's database.
export const CaseCounts = z.object({ you: z.number(), open: z.number(), all: z.number() });
export type CaseCounts = z.infer<typeof CaseCounts>;

// Vacation mode as the page shows it. Everyone who may see the companion gets `on` and `until` (an admin sees only that
// it is on); the rest is its owner's: `can` says whether it can be turned on (the Slack user token is there) and `why`
// what is missing when it cannot.
export const VacationInfo = z.object({
  on: z.boolean(), // in force now: switched on and not past its end
  until: EpochMs.nullable(),
  day: z.string(), // the day they are back (2026-12-20, the mode ends as it starts, in their zone); '' for an end saved as an exact time, or none
  note: z.string().optional(),
  off: z.array(z.string()).optional(), // 'dms' and the ids of channels the owner turned off (it answers in the rest)
  digestTime: z.string().optional(), // the time of day (HH:MM, their zone) the daily digest goes out
  can: z.boolean().optional(),
  why: z.string().optional(),
  // the team it keeps moving: each person's Slack id, their linked GitHub logins and what is missing for it to see their work
  team: z
    .array(z.object({ id: z.string(), github: z.array(z.string()), missing: z.array(z.enum(['github'])) }))
    .optional(),
  matters: z.string().optional(), // the goals and criteria the team's work is judged against
  channels: z.array(z.string()).optional(), // the team channels' ids: a top-level post there is taken as a post to the team
  routes: z.string().optional(), // who outside the dev team handles what, with their Slack ids
});
export type VacationInfo = z.infer<typeof VacationInfo>;

// What the team watch did: a reminder sent to a teammate, one its rules held back (`why`), a teammate's ask for quiet, or a
// run's account of the team's progress (`text`, a line each), or a note the person left in reply to a digest.
export const TeamRow = z.object({
  id: z.string(),
  at: EpochMs,
  kind: z.enum(['nudged', 'held', 'snoozed', 'report', 'note']),
  who: z.string(),
  text: z.string(),
  why: z.string(),
  keys: z.array(z.string()),
  matters: z.string(),
  urgent: z.string(),
  task: z.string(),
});
export type TeamRow = z.infer<typeof TeamRow>;

// What the next daily digest is written from, out of the last day (the digest itself is a few short lines made of it).
export const TeamDigest = z.object({ lines: z.array(z.string()), nudged: z.number(), held: z.number() });
export type TeamDigest = z.infer<typeof TeamDigest>;

// Where one message that came in stands: being answered, answered, given a holding reply while the owner is asked (only
// they can answer it), not sent for want of a way, or left alone (with why in `note`).
export const VacationStatus = z.enum(['working', 'sent', 'holding', 'failed', 'left']);
export type VacationStatus = z.infer<typeof VacationStatus>;

// One message that came in while vacation mode was on, and what became of it.
export const VacationRow = z.object({
  id: z.string(),
  at: EpochMs,
  who: z.string(),
  where: z.string(), // "in a direct message", "in #general"
  asked: z.string(),
  link: z.string(), // the message itself, '' when unknown
  status: VacationStatus,
  said: z.string(), // the reply that went ('' when none)
  note: z.string(), // why it was left alone, could not go, or is the owner's to answer
  task: z.string(), // its case ('' when none)
});
export type VacationRow = z.infer<typeof VacationRow>;

// GET /api/companions/:name/vacation (its owner's): the switch, and what came in, newest first.
export const VacationPage = z.object({
  vacation: VacationInfo,
  rows: z.array(VacationRow),
  counts: z.record(VacationStatus, z.number()),
  team: z.array(TeamRow),
  digest: TeamDigest,
  notes: z.array(z.string()), // what the person left in reply to a digest, kept next to their goals until the mode ends
});
export type VacationPage = z.infer<typeof VacationPage>;

// A message that went to a person or channel, from the messages table: what produced it (`source`, and `task` the key of
// its task or case, null for none), who or where, the exact text and files, and the chat app's link to it ('' for none).
export const SentMessage = z.object({
  at: EpochMs,
  source: z.enum(SENT_SOURCES),
  task: z.string().nullable(),
  to: z.string(),
  title: z.string(),
  text: z.string(),
  files: z.array(z.string()),
  link: z.string(),
  ok: z.boolean(),
});
export type SentMessage = z.infer<typeof SentMessage>;

// The messages a companion sent, newest first (GET /api/companions/:name/sent).
export const SentPage = z.object({ messages: z.array(SentMessage) });
export type SentPage = z.infer<typeof SentPage>;

export const Companion = z.object({
  name: z.string(),
  app: ChatAppId.optional(), // its home app
  apps: z.array(CompanionApp),
  caseCounts: CaseCounts,
  taskCount: z.number(), // all its tasks (`tasks` is the open ones)
  display: z.string(),
  problem: z.string(),
  profile: z.string(),
  state: CompanionState,
  mine: z.boolean(), // the viewer's own: false when an admin checks on someone else's (status and counts only)
  needsYou: z.number(), // its tasks and requests waiting on the owner: the menu's count for it
  since: EpochMs.nullable().optional(), // its heartbeat's start, and its last one (null before the first)
  seen: EpochMs.nullable().optional(),
  mode: z.string(),
  tasks: z.array(Task), // working, waiting or paused, whole; the rest are pages of their own
  events: z.array(Event), // the latest few
  sentCount: z.number().optional(), // the messages it sent to others (SentPage lists them, with its notices to the owner)
  settings: z.array(SettingField).optional(),
  health: CompanionHealth,
  decisions: z.array(Decision).optional(), // its owner only: what waits on their yes or no
  faces: Faces.optional(), // its owner only
  // the last template update agentctl applied: up-to-date, merged, conflict, reverted, would-update, skipped
  templateUpdate: z
    .object({
      state: z.string().optional(),
      detail: z.string().optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      at: z.string().optional(),
    })
    .optional(),
  channels: z.array(Channel).optional(), // only when the companion takes asks
  polls: z.array(Poll).optional(),
  pulls: Pulls.optional(), // only when the companion has a GitHub App slot
  listensOn: z.array(ListensOn).optional(),
  vacation: VacationInfo.optional(), // only a companion on Slack (a workspace app)
});
export type Companion = z.infer<typeof Companion>;

export const CompanionSecret = z.object({
  file: z.string(),
  name: z.string(),
  label: z.string(),
  about: z.string(),
  how: z.string(),
  set: z.boolean(),
  required: z.boolean(), // an optional one left unset stops nothing
  modified: EpochMs.nullable(),
  group: z.string(), // what it connects the companion to: a chat app's id, 'github' or 'notes'
});
export type CompanionSecret = z.infer<typeof CompanionSecret>;
export const CompanionSecrets = z.object({ items: z.array(CompanionSecret) });
export type CompanionSecrets = z.infer<typeof CompanionSecrets>;

// A case as the Cases tab lists it, with which filters have it.
export const Case = Task.extend({ open: z.boolean(), needsYou: z.boolean() });
export type Case = z.infer<typeof Case>;

// A page of a companion's cases (GET /api/companions/:name/cases).
export const CasePage = z.object({
  counts: CaseCounts,
  total: z.number(),
  cases: z.array(Case),
  faces: Faces.optional(),
});
export type CasePage = z.infer<typeof CasePage>;

// History's task filters: a kind, and how it went (working: also waiting or paused).
export const TaskKindFilter = z.enum(['all', 'task', 'review', 'errand']);
export type TaskKindFilter = z.infer<typeof TaskKindFilter>;
export const TaskOutcome = z.enum(['any', 'done', 'failed', 'working']);
export type TaskOutcome = z.infer<typeof TaskOutcome>;

// What History asks for: who is '*' anyone, 'me' the owner, '@Name' a person; page counts from 0.
export const TaskQuery = z.object({
  kind: TaskKindFilter,
  outcome: TaskOutcome,
  who: z.string(),
  page: z.number(),
  limit: z.number(),
  q: z.string().optional(), // words in the title or asker, or the pull request a review is of (owner/repo#N, its URL)
});
export type TaskQuery = z.infer<typeof TaskQuery>;

// A page of a companion's tasks (GET /api/companions/:name/tasks): each filter's count over all its tasks (kind under
// the outcome and who filters, outcome under kind and who, who asked over every task: '' is the owner), brief tasks.
export const TaskPage = z.object({
  counts: z.object({
    kind: z.record(TaskKindFilter, z.number()),
    outcome: z.record(TaskOutcome, z.number()),
    who: z.array(z.object({ name: z.string(), count: z.number() })),
  }),
  total: z.number(),
  page: z.number(), // the page sent: the last one when asked past it
  tasks: z.array(Task),
});
export type TaskPage = z.infer<typeof TaskPage>;
