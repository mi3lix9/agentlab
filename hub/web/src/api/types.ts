// Hub API shapes (hub/screens.py, routes.py). Times are epoch seconds; `profile` is an agent id.

export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'idle' | '';

export interface Action {
  type: 'link' | 'post';
  label: string;
  icon?: string | null;
  primary?: boolean;
  href?: string;
  url?: string;
  body?: Record<string, unknown>;
  confirm?: string | null;
}

export interface Event {
  at: number;
  kind: string;
  title: string;
  detail?: string;
  to?: string | null;
  ok?: boolean;
  source?: string;
  group?: ActivityFilter; // what it is about, on the feed (hub/screens.py _group)
}

export type ActivityFilter = 'all' | 'storage' | 'companions' | 'agents' | 'deploys' | 'failed';

/** A page of the whole feed (GET /api/activity) under one filter, with every filter's count. */
export interface ActivityPage {
  events: Event[];
  total: number;
  page: number;
  counts: Record<ActivityFilter, number>;
}

/** An agent's one state (hub/domains.py agent_state): online is its container up AND the agent answering; starting
 * for a while after its container (re)starts; not answering when up but silent; offline when nothing runs. */
export type AgentOnline = 'online' | 'starting' | 'not answering' | 'offline';

export interface Nav {
  attention: number;
  agents: {
    name: string;
    up: boolean; // its container runs (state says whether the agent answers)
    state: AgentOnline;
    mine: boolean; // the viewer's own: false when an admin sees someone else's
    host?: boolean; // the host agent: root on the machine, not a container (admins only)
    companions: { name: string; display: string; live: boolean; waiting: number }[];
  }[];
  colors?: Record<string, string>;
  allAgents: boolean;
  system: { key: string; path: string; label: string; count?: number; note?: string }[];
  display: boolean;
}

export interface Container {
  name: string;
  service: string;
  state: string;
  status: string;
  image: string;
  healthy: boolean;
}

export interface Stack {
  id: string;
  label: string;
  profile: string | null;
  role: string | null;
  containers: Container[];
  state?: AgentOnline; // an agent's own stack: whether the agent itself answers
}

export interface Pool {
  size: number;
  used: number;
  avail: number;
  fs?: string; // a storage disk's filesystem as mounted: 'btrfs', 'ext4', …
  converted?: number; // when its conversion to btrfs finished
}

export interface NeedItem {
  tone: 'bad' | 'warn' | 'info';
  icon: string;
  title: string;
  detail: string;
  since?: number;
  actions: Action[];
  count: number; // how many things waiting on you it stands for (hub/needs.py); 0: worth a look, waits on no one
  to?: string | null; // where its row opens: a hub path, or a link out (http)
  who?: string; // the person it keeps waiting ('' when only you)
  companion?: { name: string; display: string; app: ChatAppId } | null; // the companion it is about
  decisions?: Decision[]; // the decisions it stands for, yours only: each its own row in the inbox
}

export interface Overview {
  tiles?: {
    agents: { online: number; total: number; link: boolean; off?: { name: string; state: AgentOnline }[] };
    companions?: { live: number; total: number; waiting: number; link: string; apps?: string[]; appIds?: ChatAppId[] };
    disk?: Pool | null;
    diskLabel?: string;
    memory?: { usedMB: number; poolMB: number };
  };
  needs?: NeedItem[];
  snoozed?: Record<string, number>; // inbox rows you put off: row key -> until (epoch s)
  activity?: Event[];
  stacks?: { at?: number; rows: Stack[] };
  reviews?: ReviewSummary[];
  converts?: Convert[];
}

/** A companion's PR reviews at a glance (outcome names as in lib/pulls.ts). */
export interface ReviewSummary {
  name: string;
  display: string;
  profile: string;
  open: number;
  counts: Partial<Record<string, number>>;
  batch: { of: number; done: number; now: { number: number; title: string } | null } | null;
}

/** How busy an agent is, as counts only: the hub never sends what a chat is about. */
export interface NowAgent {
  name: string;
  chat: string;
  running: number; // the owner's chats
  background: number; // started through T3's API, e.g. a companion's review
  waiting: number; // asking a question or an approval
  done: number; // finished in the last 6 hours
  failed: number; // failed in the last 6 hours, not counting usage-limit stops
  limited: number; // paused by a usage limit; the resumer continues them once it resets
  resumesAt: number | null; // the soonest of their resets, when one says
}

export interface NowBoard {
  agents: NowAgent[];
  at?: number;
}

export interface Account {
  key: string;
  label: string;
  signedIn: boolean;
  active: boolean;
  detail: string;
}

export interface AgentCard {
  name: string;
  online: boolean; // it answered: its details are here
  state?: AgentOnline;
  mine?: boolean; // the viewer's own (absent while it is offline)
  host?: boolean; // the host agent: root on the machine, not a container (admins only)
  onboarded?: boolean;
  accounts?: Account[];
  connectors?: { key: string; name: string; added: boolean; signedIn: boolean }[];
  // terminal, files, browser: absent when the agent has none (the host agent); browser null while none is open
  links?: { chat: string; terminal?: string; files?: string; browser?: string | null };
  companions?: { name: string; display: string; app?: ChatAppId; apps: ChatAppId[]; live: boolean }[];
  resources?: { usedMB: number; limitMB: number | null; running: string[]; waiting: string[]; paused: number };
}

export type PairLink =
  { available: true; kind: 'browser' | 'app'; url: string; expires: string; id: string } | { available: false; reason: string };

// A chat a usage limit stopped and the "continue" its agent's resumer sends it (image/accounts/resumer.py)
export type NudgeState = 'scheduled' | 'sent' | 'failed' | 'dropped' | 'gave_up' | 'cancelled';
export interface Nudge {
  run: string;
  thread: string;
  title: string;
  stopped: number; // epoch
  resets_at: number | null; // epoch; null when nothing said
  due: number; // epoch: a minute after the reset
  state: NudgeState;
  at: number; // when it last moved
  tries: number;
  note: string;
  by: 'schedule' | 'hub';
  link: string; // opens the chat in the T3 app ('' when unknown)
}

export interface Device {
  id: string;
  label: string;
  ip: string;
  userAgent: string;
  created: string;
  lastSeen: string;
  expires: string;
  connected: boolean;
}

export interface Onboarding {
  done: boolean;
  ready: boolean; // at least one AI account is signed in
  steps: { id: 'claude' | 'codex' | 'connectors' | 'github'; done: boolean; optional: boolean }[];
}

export interface Agents {
  agents: AgentCard[];
  memory?: { usedMB: number; poolMB: number };
}

export interface AgentPage {
  agent: AgentCard;
  up: boolean;
  companions: {
    name: string;
    display: string;
    app?: ChatAppId;
    apps: CompanionApp[];
    state: CompanionState;
    tasks: number;
    working: number;
    waiting: number;
  }[];
  containers?: Stack[];
  disk?: Pool | null;
  convert?: Convert | null; // its disk's conversion to btrfs, while one is under way
  owner: string;
  mine: boolean; // false when an admin views someone else's
  public?: { name: string; port: number; path: string; url: string }[]; // its public URLs ([public])
}

export interface Flow {
  key: string;
  name: string;
  hint: string;
  mode: string;
  signedIn: boolean;
  detail: string;
  active: boolean;
  url: string;
  code: string;
  done: boolean;
  screen: string;
  mcpReady?: boolean;
}

export interface ConnectorFlow {
  active: boolean;
  url: string;
  finished: boolean;
  ok: boolean;
  screen: string;
}

export interface Connector {
  key: string;
  name: string;
  what: string;
  added: boolean;
  custom: boolean;
  ready: boolean;
  flow?: ConnectorFlow;
}

export interface PoolWindow {
  label: string;
  /** 0-100 */
  used: number;
  /** epoch seconds; null when unknown */
  resetsAt: number | null;
}

export interface PoolAccount {
  name: string;
  provider: 'claude' | 'codex';
  disabled: boolean;
  /** the account new requests go to */
  current: boolean;
  /** why it can't serve until signed in again ('' = fine) */
  problem: string;
  /** why rotation skips it for now (near its limit, rate limited) */
  resting: string;
  windows: PoolWindow[];
}

/** This agent's own account pool (TeamClaude) and its two sign-ins. */
export interface AccountPool {
  running: boolean;
  routes: { claude: boolean; codex: boolean };
  accounts: PoolAccount[];
  flows: Flow[];
}

export interface AccountsPage {
  agent: string;
  owner: string;
  notice: string;
  keys: { label: string; value: string }[];
  ai: Flow[];
  github: Flow;
  tools?: Flow[]; // absent on older agents
  connectors: Connector[];
  pool?: AccountPool; // absent on older agents
  devices: Device[];
  onboarding: Onboarding;
  env?: Record<string, { masked: string; length: number }>;
  browserUp: boolean;
  browserUrl: string | null;
  codeMode?: boolean; // absent on older agents
}

export type CompanionState = 'live' | 'disconnected' | 'offline' | 'unconfigured';
/** The chat app a companion lives in, one of /api/chat-apps' ids (absent from older hubs: the first app). */
export type ChatAppId = string;

/** One chat app as the hub's registry has it (GET /api/chat-apps), in the order the hub lists them. */
export interface ChatAppInfo {
  id: ChatAppId;
  name: string;
  /** SVG path, 24×24 viewBox, stroked. */
  icon: string;
  words: { made: string; dm: string; dmShort: string; noPeople: string; about: string; channelMark: string };
  markup: 'slack' | 'markdown';
  pairing: 'bot' | 'device';
  /** Its people are added by phone number, one at a time. */
  byNumber: boolean;
  /** Has a workspace: team mode, errands as the owner, "everyone" review requests. */
  workspace: boolean;
  /** Can hold the review-requests channel. */
  requestsChannel: boolean;
}
// paused: stopped by a usage limit; T3 resumes it when the limit resets
export type TaskStatus = 'working' | 'waiting' | 'paused' | 'done' | 'failed' | 'stopped';

export interface Task {
  id: string;
  title: string;
  kind: 'task' | 'errand' | 'review';
  requester: string;
  /** The audit: who started it ('' = you), how ("in #general", "from the hub"...), who approved it first. */
  startedBy?: string;
  via?: string;
  /** Where they asked ('#ask-tech', 'a DM'; '' unknown), from the link to their message: an errand's own thread is in your DM. */
  where?: string;
  approvedBy?: string;
  status: TaskStatus;
  waiting: string;
  outcome: string;
  startedAt: number;
  endedAt: number | null;
  resumesAt?: number | null; // epoch, while paused
  slack: string; // the message link in its chat app (Slack or t.me), whatever the app
  t3: string;
  poll: string | null;
  /** Who the conversation is with: you, a colleague you let use the companion, or someone you ran an errand for. */
  party: 'owner' | 'colleague' | 'errand';
  /** Where it stands (companion/bot/machine.py). */
  phase: Phase | '';
  /** Your private thread with the companion about this case in its chat app ('' for your own tasks). */
  caseLink: string;
  /** The ledger: every message in and out and everything waiting on you, oldest first (companion/bot/ledger.py). */
  items: CaseItem[];
  /** Where its T3 chat started and why (companion/bot/projects.py); null from a companion too old to say. */
  route: Route | null;
  /** '81/144': messages copied into your DM copy of the case; '' outside cases. */
  copied: string;
  /** '700/8685': an old copy thread the companion is deleting after the case was copied again; '' when none. */
  clearing: string;
  /** A long case, summarized by the agent's quick model ('' until the thread is long enough). */
  summary: string;
  /** The case's thread as it stands in its chat app, oldest first: what your copy thread shows ([] outside cases). */
  conversation: ConversationLine[];
  /** An older closed task on the companion page: only its last item, no conversation (GET …/tasks/:id has them). */
  brief?: boolean;
}

/** One message of a case's thread as it stands in its chat app (companion ThreadLine). */
export interface ConversationLine {
  ts: string;
  who: string;
  kind: 'person' | 'owner' | 'companion' | 'app';
  avatar: string;
  app: ChatAppId;
  where: string;
  text: string;
  files: string[];
  state: 'said' | 'edited' | 'deleted';
  link: string;
  /** The colleague's thread, or your private thread with the companion; missing on lines saved before there was one. */
  side?: 'thread' | 'private';
  /** How the text is written: Markdown, or Slack's own markup; missing on lines saved before. */
  markup?: 'markdown' | 'slack';
  at: number;
}

export type RouteBy = 'repo' | 'named' | 'channel' | 'thread' | 'topic' | 'default' | 'checkout' | 'earlier';

export interface Route {
  project: string;
  by: RouteBy;
  why: string;
}

export type Phase =
  'working' | 'waiting_owner' | 'waiting_answer' | 'paused' | 'answered' | 'nothing_to_do' | 'stopped' | 'failed';

/** Each kind moves through its own states; nothing is inferred. */
export type ItemState =
  | 'received'
  | 'awaiting_owner'
  | 'approved'
  | 'sent'
  | 'silent'
  | 'applied'
  | 'refused'
  | 'rejected'
  | 'replaced'
  | 'withdrawn'
  | 'failed'
  | 'dry_run'
  | 'lost';

export interface CaseItem {
  seq: number;
  /** in: to the companion; final: the agent's last word of a turn; message: one it sent or wants to send */
  kind: 'in' | 'final' | 'message' | 'edit' | 'approval' | 'credential' | 'poll_change' | 'review';
  state: ItemState;
  at: number;
  /** colleague | requester | owner | thread | channel | people (messages); case | thread (final) */
  to?: string;
  /** who it is from (in) or for (out), as people read it: "Sara", "#incidents" */
  label?: string;
  text?: string;
  files?: string[];
  /** between you and the companion only */
  private?: boolean;
  /** why it was refused or failed, or what replaced it */
  note?: string;
  action?: string;
  details?: string;
  /** a side answer (status? / btw): no turn, the chat was not messaged */
  side?: boolean;
  question?: boolean;
  where?: string;
  /** an outgoing message's files, each in its own state (companion/bot/attachments.py) */
  attachments?: Attachment[];
  history: [ItemState, number][];
}

/** A file on an outgoing message: ready to go, held back by the gate, sent, failed (the upload), or withheld (its
 * message never went); note says why. */
export interface Attachment {
  name: string;
  state: 'ready' | 'held' | 'sent' | 'failed' | 'withheld';
  note: string;
}

export interface Poll {
  id: string;
  task: string;
  open: boolean;
  closes: number;
  closed: number | null;
  question: string;
  channel: string;
  link: string;
  multiple: boolean;
  options: { label: string; votes: number; voters: { name: string; avatar: string }[] }[];
}

export interface SettingField {
  key: string;
  label: string;
  help?: string;
  type: 'choice' | 'bool' | 'text' | 'people' | 'links';
  /** For text: where its values come from, so the hub offers a picker instead of a box. */
  source?: 'channels' | 'github_people' | 'github_repos';
  options?: { value: string; label: string; help?: string; avatar?: string }[];
  /** Shown only while each named setting has one of these values. */
  when?: Record<string, string[]>;
  default?: unknown;
  value: unknown;
  /** Its settings group; a companion older than groups sends none (shown under Advanced). */
  group?: SettingGroup;
  /** A people setting's: the chat app each person (value or option) is of, '' for none. */
  app_of?: Record<string, ChatAppId>;
}

export type SettingGroup = 'who' | 'reviews' | 'posts' | 'advanced';

/** Something waiting for the owner's yes or no (companion/bot/decisions.py), or how a hub answer turned out. */
export interface Decision {
  id: string;
  kind: 'approval' | 'reply' | 'post' | 'edit' | 'login' | 'request' | 'draft';
  // waiting on the owner; deciding: the hub answered and the companion is acting; approved, declined: done;
  // stale: decided in the chat app, replaced or withdrawn first; failed: acting on it failed (it still waits there)
  state: 'waiting' | 'deciding' | 'approved' | 'declined' | 'stale' | 'failed';
  at: number;
  title: string;
  body: string; // Markdown
  who: string;
  task: string; // its task's id ('' for a request or a draft)
  yes: string;
  no: string;
  result: string;
  change?: boolean; // it takes a one-line "change it" instruction (a companion that says so)
  avatar?: string; // in the inbox: who it is for or from, their picture in the chat app ('' when none)
}

/** Whether the companion is reaching its chat app and the agent. */
export interface CompanionHealth {
  connected?: boolean; // to all its chat apps
  down: string[]; // the chat apps it can't reach (each app's own state: apps[].state)
  workspace: string;
  channels: number;
  people: number;
  agentUp?: boolean | null; // null: a companion too old to say
}

/** Where a channel's connection stands (companion/tables.py ChannelState), derived once by the hub. */
export type ChannelState = 'needs_setup' | 'pairing' | 'connecting' | 'live' | 'down' | 'paused';

/** A chat app a companion runs on (a channel); connected is null until the bot says. */
export interface CompanionApp {
  id: ChatAppId;
  name: string;
  connected: boolean | null;
  state: ChannelState;
  detail: string; // why it is down, connecting or waiting ('' when all is well)
  since: number | null; // when it entered that state
  link: string; // the bot's own address (https://t.me/<bot>, the Slack workspace), or ''
  home: boolean; // where what belongs to no conversation reaches you
  paused: boolean; // you turned it off
  features: ChannelFeature[]; // what its app can do that you turn on or off ([] until the companion says)
}

/** What links your phone to a WhatsApp companion (companion/tables.py WhatsappLink): a QR code to scan, a code to
 * type on the phone, or why WhatsApp refused. Yours alone: the hub shows it only to the person it works for. */
export interface WhatsappLink {
  state: 'qr' | 'code' | 'failed';
  qr?: string; // a PNG data URI
  code?: string;
  expires?: number; // epoch s: the QR is renewed by then, the code is good until then
  error?: string;
  at?: number;
}

/** A feature of one channel (companion/bot/config.py FEATURES), with your choice. */
export interface ChannelFeature {
  key: string;
  label: string;
  help: string;
  type: string;
  value: unknown;
}

/** A kind of notice to the owner (companion/policy.py NoticeKind); an answer is never one. */
export type NoticeKind = 'approval' | 'question' | 'finished' | 'failed' | 'review';

/** A kind of work a routing rule can match (companion/policy.py Work). */
export type Work = 'task' | 'review' | 'errand' | 'post' | 'poll';

/** When a rule applies (policy.Match): every part given must hold. */
export interface Match {
  came_in_on?: ChatAppId;
  work?: Work[];
  by?: 'owner' | 'person' | 'access';
  project?: string;
  words?: string[];
}

/** What a rule does (policy.Action). */
export type RuleAction =
  { do: 'notify'; to: string } | { do: 'instructions'; text: string } | { do: 'approval' } | { do: 'post'; channel: string };

export interface Rule {
  id: string;
  position: number;
  enabled: boolean;
  match: Match;
  action: RuleAction;
  note: string;
}

/** Where its notices to you go (GET /api/companions/<name>/routing). */
export interface Routing {
  notices: Record<NoticeKind, string>; // 'origin' (where the work started), 'home' or an app id
  rules: Rule[]; // in order: the first that matches decides
  broken: { id: string; note: string; why: string }[]; // saved rules the companion leaves out, and why
  apps: ChatAppId[];
  home: ChatAppId;
}

/** The owner's standing instructions (GET /api/companions/<name>/instructions): 'companion' (everywhere) and each app's
 * (its conversations only); '' where none are set. */
export interface Instructions {
  instructions: Record<string, string>;
}

/** Where one kind of notice goes in a dry run. */
export interface Where {
  to: ChatAppId;
  origin: boolean; // where the work started
  why: string; // 'rule "<note>"' | 'rule <n>' | 'kind <kind>' | 'fallback: <app> is not reachable'
}

/** A dry run's answer (POST /api/companions/<name>/routing/try): its `kind`'s place, every kind's, and the rule that
 * decides each kind of action ('' for the rule tried unsaved, null for none). */
export interface RoutingTry extends Where {
  notices: Record<NoticeKind, Where>;
  first: Record<RuleAction['do'], string | null>;
}

export interface Companion {
  name: string;
  app?: ChatAppId; // its home app
  apps: CompanionApp[];
  caseCounts: CaseCounts; // counted in its database
  taskCount: number; // all its tasks, counted in its database (`tasks` is the newest window)
  display: string;
  problem: string;
  profile: string;
  state: CompanionState;
  mine: boolean; // the viewer's own: false when an admin checks on someone else's (status and counts only)
  needsYou: number; // its tasks and requests waiting on you: the menu's count for it
  since?: number;
  seen?: number;
  mode: string;
  tasks: Task[];
  events: Event[];
  sentThisWeek: Event[];
  delivered?: Event[];
  settings?: SettingField[];
  health: CompanionHealth;
  decisions?: Decision[]; // its owner only: what waits on their yes or no
  faces?: Faces; // its owner only: the pictures its people, it and you have in the chat app
  // the last template update agentctl applied: up-to-date, merged, conflict, reverted, would-update, skipped
  templateUpdate?: { state?: string; detail?: string; from?: string; to?: string; at?: string };
  channels?: Channel[]; // only when the companion takes asks
  polls?: Poll[];
  pulls?: Pulls; // only when the companion has a GitHub App slot
}

export interface Pulls {
  // people: who can work on the repos the App sees (Leafy refreshes it hourly)
  github: {
    ready: boolean;
    bot: string;
    accounts: string[];
    at: number;
    error: string;
    people?: GithubPerson[];
    repos?: string[];
  };
  me: string; // the owner's GitHub username
  items: Pull[];
}

export type Ci = 'passing' | 'failing' | 'running' | '';
/** Where a PR stands, one answer each (hub screens.outcome): what the filter counts and narrows by. */
export type PullOutcome = 'blocking' | 'findings' | 'clean' | 'reviewing' | 'failed' | 'unreviewed' | 'draft';

export interface Pull {
  id: string; // owner/repo#123
  repo: string;
  number: number;
  title: string;
  url: string;
  draft: boolean;
  author: string;
  avatar: string;
  labels: { name: string; color: string }[];
  additions: number;
  deletions: number;
  created: string;
  updated: string;
  head: string;
  ci: Ci;
  review: PullReview | null;
  outcome: PullOutcome;
}

export interface PullReview {
  status: TaskStatus | 'queued';
  outcome: string;
  task: string;
  head: string; // the commit it reviewed
  at: string;
  url?: string;
  t3?: string;
  slack?: string;
  // open = earlier findings that still stand; open_blocking = how many of those block
  counts?: { findings: number; blocking: number; open: number; open_blocking: number; qa: string } | null;
  run?: { n: number; of: number; done: boolean }; // its place in the batch being reviewed now
  resumes_at?: number | null; // epoch, while paused
  detail?: ReviewDetail; // only once the review is done
}

/** A finished review in brief; GitHub keeps the full text. */
export interface ReviewDetail {
  findings: {
    title: string;
    severity: 'blocking' | 'non-blocking';
    lane: string;
    path: string;
    line: number | null;
    start_line: number | null;
    body: string;
    link: string;
    excerpt?: string; // the diff lines it sits on; reviews from before have none
  }[];
  qa: { verdict: string; text: string; url: string };
  review_url: string;
}

export interface CompanionSecrets {
  items: {
    file: string;
    name: string;
    label: string;
    about: string;
    how: string;
    set: boolean;
    required: boolean; // secrets-map.json's flag: an optional one left unset stops nothing
    modified: number | null;
    group: string; // what it connects the companion to: a chat app's id, 'github' or 'notes'
  }[];
}

export interface Channel {
  id: string;
  name: string;
  member: boolean; // the companion can post there
  app?: ChatAppId; // its chat app (a companion older than it doesn't say)
}

export interface Services {
  domains: { profile: string; stacks: Stack[] }[];
  other: Stack[];
}

export interface ConfigRow {
  id: string;
  label: string;
  profile: string | null;
  role: string | null;
  modified: number;
  companion: string | null;
}

export interface Configs {
  domains: { profile: string; stacks: ConfigRow[] }[];
  other: ConfigRow[];
}

export interface ConfigFile {
  id: string;
  label: string;
  role: string | null;
  text: string;
  path: string;
  deploys: Event[];
}

export interface FolderSize {
  path: string;
  bytes: number;
  /** What the folder is, for the biggest ones. */
  hint?: string;
}

/** How the agents' stored bytes add up to the pool's used figure. */
export interface Reconcile {
  now: number;
  atScan: number;
  /** Every agent's folders as stored at the scan: after compression, shared data once. */
  folders: number;
  /** The disk's own bookkeeping: file tables and checksums. */
  overhead: number;
  /** Change since the scan (negative after a cleanup). */
  since: number;
}

export interface ProfileUsage {
  name: string;
  total: number;
  top: FolderSize[];
  biggest: FolderSize[];
}

export interface DiskScan {
  at: number;
  took: number;
  profiles: ProfileUsage[];
  reconcile?: Reconcile | null;
}

/** No numbers while the disk is not mounted. */
export type PersonDisk = { email: string; agents: string[] } & Partial<Pool>;

export interface Storage {
  reported: boolean;
  mode: 'shared' | 'per-person';
  manage: boolean; // may rescan and clean up
  pool?: Pool | null;
  people: PersonDisk[];
  converts?: Convert[];
  images?: DiskImage[]; // an admin's: every disk image in <data>/disks
  events: Event[];
  scan?: DiskScan;
}

export type CleanupKind = 'container' | 'network' | 'volume' | 'process' | 'zombie' | 'worktree' | 'docker' | 'files' | 'temp';

/** One thing a cleanup found (packages/contracts host.ts CleanupItem): cleaned (in a preview: would be), left, or failed. */
export interface CleanupItem {
  kind: CleanupKind;
  agent: string; // '' = the server's own
  name: string;
  outcome: 'cleaned' | 'skipped' | 'failed';
  why: string;
  bytes: number;
}

export interface CleanupRun {
  at: number;
  took: number; // s
  dry: boolean;
  why: string;
  freed: number; // bytes
  items: CleanupItem[];
  cleaned: number;
  skipped: number;
  failed: number;
}

/** The Cleanup page (an admin's): the janitor's schedule, the job under way, the preview and the runs kept. */
export interface Cleanup {
  reported: boolean; // the host answered
  next: number | null; // epoch ms of the next scheduled run
  pattern: string | null;
  // since: epoch ms; step: what it is doing now ("Checking netzero's processes…"), once it says
  running: { preview: boolean; state: 'queued' | 'running'; since: number; step?: string | null } | null;
  failed: { reason: string; at: number | null } | null;
  preview: CleanupRun | null;
  runs: CleanupRun[];
}

/** A disk image file; one no agent uses is left by its person's last agent's removal (agentctl disk list). */
export interface DiskImage {
  person: string; // its name: the owner's email as a slug
  real: number; // bytes it takes on the server's disk (sparse: less than size)
  size: number;
  changed: number;
  used: boolean;
  peek?: { at: number; fs: string; folders: { path: string; bytes: number }[] } | null; // what "Look inside" found
}

/** A disk's ext4 -> btrfs conversion under way (cli/agentlab/convert.py's state, via the host watcher). */
export interface Convert {
  disk: string; // 'pool', or the owner's slug
  state: 'starting' | 'copying' | 'waiting' | 'switching' | 'paused' | 'blocked';
  at: number;
  why: string; // paused: what stopped it; blocked: the package it waits for
  data: number; // bytes on the ext4 disk when the copy began
  copied?: number; // bytes this pass so far
  rate?: number; // bytes/s
  eta?: number; // s left, 0 unknown
  passes?: number; // 1 the bulk copy, more the catch-up passes
  fresh?: boolean; // the pass began on an empty image: copied / data is how far it is
  busy?: string[]; // while waiting: the agents mid-turn
  agents?: string[];
  running?: boolean; // its job runs
}

export interface Secret {
  name: string;
  label: string;
  used_by: string[];
  about: string;
  how: string;
  modified: number;
  versions: number;
  effect: string;
  kinds: SecretKind[];
  /** '' for cluster secrets, else the extra folder's label. */
  group: string;
}

export type SecretKind = 'restart' | 'copy' | 'read' | 'unmapped';

export interface Secrets {
  items: Secret[];
  events: Event[];
}

export interface Notifications {
  configured: boolean; // BARK_URL is set
  barkUp: boolean;
  barkPublic: string;
  person: string; // whose phone this page sets up: the signed-in person
  agents: number; // their own agents: an agent's pings go to its owner only
  watching: number;
  settings: { deviceKey: string; minMinutes: number; muted: boolean; encrypt: boolean; encKey: string };
  /** Homelab alerts, each kind on or off; null for someone who isn't an admin. */
  alerts: Record<AlertKind, boolean> | null;
  recent: Event[];
}

export type AlertKind = 'memory' | 'autoheal' | 'services' | 'watchdog';

export type DisplayMode = 'show' | 'present' | 'hide';

export interface DisplaySettings {
  presenting: boolean;
  groups: { name: string; items: { key: string; label: string; mode: DisplayMode }[] }[];
}

export interface ManagedAgent {
  id: string;
  owner: string;
  memory: string;
  cpus: number;
  customMemory: boolean;
  customCpus: boolean;
  state: 'up' | 'starting' | 'down';
  used?: number | null; // bytes in its folder, from the last storage scan
  disk?: Pool | null; // its person's disk (per-person storage)
}

export interface Job {
  id: string;
  op: string;
  title: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  by?: string;
  queued?: number;
  started?: number;
  finished?: number;
  ok?: boolean;
  message?: string;
}

export interface Manage {
  agents: ManagedAgent[];
  owners: string[];
  defaults: { memory?: string; cpus?: number };
  storage: {
    mode: 'shared' | 'per-person';
    personSize: string;
    hostReserve: string;
    host?: Pool | null;
    pool?: Pool | null;
    people: PersonDisk[];
  };
  jobs: Job[];
  watcher: boolean;
  access: {
    mode: string;
    cloudflare: boolean;
    published: boolean; // agents on their own host ports (a one-person setup)
    fixedOwner: string; // set when every agent here is this person's
  };
  address?: Addresses; // on a tailnet only
}

/** The machine's short tailnet name links use ('' when none), and the hub on it and on the full MagicDNS name. */
export interface Addresses {
  short: string;
  set: boolean; // set by the admin rather than found
  full: string;
  hub: string;
  hubFull: string;
}

export interface GithubPerson {
  login: string;
  avatar: string;
}

/** How many cases each filter has, counted by the hub in the companion's database. */
export interface CaseCounts {
  you: number;
  open: number;
  all: number;
}

/** A case as the Cases tab lists it, with which filters have it (the hub's own test for each). */
export interface Case extends Task {
  open: boolean;
  needsYou: boolean;
}

/** A page of a companion's cases (GET /api/companions/:name/cases). */
export interface CasePage {
  counts: CaseCounts;
  total: number;
  cases: Case[];
  faces?: Faces;
}

/** History's task filters: a kind, and how it went (working: also waiting or paused). */
export type TaskKindFilter = 'all' | 'task' | 'review' | 'errand';
export type TaskOutcome = 'any' | 'done' | 'failed' | 'working';

/** What History asks for: who is '*' anyone, 'me' you, '@Name' a person; page counts from 0. */
export interface TaskQuery {
  kind: TaskKindFilter;
  outcome: TaskOutcome;
  who: string;
  page: number;
  limit: number;
}

/** A page of a companion's tasks (GET /api/companions/:name/tasks): each filter's count over all its tasks (kind
 * under the outcome and who filters, outcome under kind and who, who asked over every task: '' is you), brief tasks. */
export interface TaskPage {
  counts: {
    kind: Record<TaskKindFilter, number>;
    outcome: Record<TaskOutcome, number>;
    who: { name: string; count: number }[];
  };
  total: number;
  page: number; // the page sent: the last one when asked past it
  tasks: Task[];
}

/** The pictures the chat app has (avatar URLs, '' where none): people by name, the companion's own icon, yours. */
export interface Faces {
  people: Record<string, string>;
  companion: string;
  owner: string;
}

/** A site search hit besides pages (GET /api/search): a case or task, a person who asked, a pull request. */
export interface Found {
  kind: 'Case' | 'Task' | 'Person' | 'Pull request';
  label: string;
  hint: string;
  to: string;
}

/** Docket, the cluster's issue tracker (/api/docket/*, the Docket service's own API through the hub;
 * packages/contracts/src/docket.ts). Times are epoch milliseconds. */
export type DocketStatusType = 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled';
export type DocketRole = 'backlog' | 'ready' | 'working' | 'review' | 'done' | 'canceled';
export type DocketBoardKind = 'team' | 'private';
export type DocketBoardRole = 'owner' | 'member' | 'viewer';
export type DocketPriority = 0 | 1 | 2 | 3 | 4; // Linear's: 0 none, 1 urgent, 2 high, 3 medium, 4 low
export type DocketStage =
  | 'queued'
  | 'planning'
  | 'plan_ok'
  | 'working'
  | 'pr_open'
  | 'reviewing'
  | 'fixing'
  | 'merge_ok'
  | 'merging'
  | 'merged'
  | 'blocked'
  | 'stopping'
  | 'stopped'
  | 'failed';
export type DocketWaits = '' | 'you' | 'someone' | 'stuck';
/**
 * A stopping, stopped or failed run's T3 chats: requesting (a stop must be sent), confirming (sent; T3 is read until
 * it shows them settled), halted (T3 showed them settled: a stopping run is stopped then), stuck (they could not be
 * stopped: stop them in T3).
 */
export type DocketHalt = 'requesting' | 'confirming' | 'halted' | 'stuck';
export type DocketEstimates = 'off' | 'linear' | 'fibonacci' | 'exponential' | 'tshirt';

/** Who did something, or whom an issue is for: a person, or a person's agent (optionally in a companion's role). */
export type DocketActor = { kind: 'person'; email: string } | { kind: 'agent'; agent: string; companion?: string };

export interface DocketCounts {
  open: number;
  ready: number;
  working: number;
  review: number;
  waiting: number; // issues whose run waits on its agent's owner
}

export interface DocketPerson {
  email: string;
  handle: string;
  name: string;
}

export interface DocketBoardSummary {
  id: string;
  key: string;
  name: string;
  kind: DocketBoardKind;
  role: DocketBoardRole;
  counts: DocketCounts;
  linear: boolean;
  members: number; // people on it (a private board: its owner)
}

/** A person's boards; an admin also gets how much is on the boards they are not on, never what. */
export interface DocketBoards {
  boards: DocketBoardSummary[];
  others: { id: string; kind: DocketBoardKind; label: string; counts: DocketCounts }[];
  me: DocketPerson;
}

export interface DocketStatus {
  id: string;
  name: string;
  type: DocketStatusType;
  color: string; // #rrggbb, Linear's
  position: number;
  role: DocketRole | null; // the pipeline's role it carries
  linear: string; // the Linear state it follows ('' : by type)
}

export interface DocketLabel {
  name: string;
  color: string;
}

/** A project: a repository the pipeline works in. */
export interface DocketProject {
  id: string;
  name: string;
  repo: string;
}

/** A saved view: what the list or board shows, kept on the board for every device. */
export interface DocketView {
  id: string;
  name: string;
  shared: boolean; // the board's members see it; else only its maker
  filters: Record<string, unknown>;
  group: string;
  sort: string;
  layout: 'board' | 'list';
}

export interface DocketPipeline {
  on: boolean;
  start: 'auto' | 'ask'; // ask: each start waits for the agent owner's Start
  plans: 'always' | 'risky' | 'never';
  merge: 'ask' | 'low_risk' | 'never';
  rounds: number;
  wip: number; // runs at once per agent on this board
  repo: string; // the default repository ('' : each issue's project says)
  agent: string; // the board's default agent, one of its setter's own ('' : none)
  autoPickup: boolean; // Ready issues unassigned or the owner's go to the default agent by themselves
}

export interface DocketLinear {
  state: 'off' | 'setup' | 'ok' | 'error';
  team: string;
  label: string;
  comments: boolean;
  note: string;
  at: number; // the last sync
  teams: { id: string; key: string; name: string }[];
  me: string; // the key's Linear user, by name ('' : not known yet)
  // the re-sync of every linked issue: "Re-syncing 340 of 1,214" while running
  repair: { state: '' | 'running' | 'done' | 'error'; done: number; total: number; changed: number; at: number; note: string };
}

/** Someone in Linear who is not on the board, as Linear shows them; read-only. */
export interface DocketLinearPerson {
  id: string;
  name: string;
  email: string;
  avatar: string;
}

/** An issue at the other end of a relation, or a parent: on the board (issue is its id), or only in Linear (issue '',
 * read-only). */
export interface DocketIssueRef {
  issue: string;
  identifier: string;
  title: string;
  state: string; // its status's name, or Linear's state's
  closed: boolean;
  url: string; // Linear's ('' : on the board only)
}

/** A pull request or another link on an issue. */
export interface DocketLink {
  id: string;
  url: string;
  title: string;
  pr: { repo: string; number: number; state: string } | null;
  by: string;
  at: number;
  linear: boolean; // Linear has it
}

/** Whom an issue can be assigned to on a board: its members, their agents and those agents' companions' roles. */
export interface DocketAssignable {
  assignee: DocketActor;
  name: string;
  handle: string;
  owner: string; // the person it is, or whose agent it is
}

/** One of the viewer's companions as Docket knows it (its role and prompt stay on the agent). */
export interface DocketCompanion {
  agent: string;
  handle: string;
  name: string;
  tools: string[];
  bot: string;
}

export interface DocketAsk {
  kind: 'plan' | 'merge' | 'start' | 'stop' | 'question';
  text: string;
  at: number;
  to: string; // the agent owner it waits on
  mergeAt: number; // > now while a merge's yes can still be undone
}

export interface DocketCard {
  id: string;
  board: string;
  identifier: string; // ENG-12
  number: number;
  title: string;
  status: string; // a DocketStatus id
  position: number;
  priority: DocketPriority;
  labels: string[];
  project: string; // a project id ('' : none)
  assignee: DocketActor | null;
  assigneeName: string;
  linearAssignee: DocketLinearPerson | null; // Linear's assignee when not on the board (assignee is then null)
  mine: boolean; // assigned to the viewer or one of their agents
  estimate: number | null;
  due: string; // YYYY-MM-DD or ''
  parent: string; // the issue it is under ('' : none)
  children: [number, number]; // sub-issues [done, all]
  comments: number;
  blocked: boolean; // an open issue blocks it
  waitingOn: string[]; // the open issues blocking it, by identifier
  closed: boolean; // in a done or canceled status
  duplicateOf: string; // the issue it duplicates, by identifier ('' : none)
  cycle: { id: string; number: number; name: string; starts: string; ends: string } | null; // Linear's
  milestone: { id: string; name: string } | null; // Linear's
  links: number; // its links and PRs
  creator: DocketActor;
  stage: DocketStage | null;
  halt: { state: DocketHalt; why: string } | null; // a stopped or failed run's chats (null: not over, or none)
  ask: DocketAsk | null;
  pr: { repo: string; number: number; url: string } | null;
  note: string; // where its run stands, in a line
  picked: string; // why its run's agent picked the repository it works in ('' : the board or project named it)
  waitsOn: DocketWaits;
  linear: { key: string; url: string; synced: '' | 'ok' | 'pending' | 'error' };
  archived: boolean;
  created: number;
  updated: number;
  entered: number; // when it came into its status
}

/** A background job as every stack's API shows it (packages/contracts/src/jobs.ts). */
export interface JobView {
  queue: string;
  id: string;
  name: string;
  title: string;
  link?: { label: string; href: string }; // what it is for: its T3 chat, PR or Docket card (the viewer's own only)
  schedule?: string; // the schedule that added it
  state: JobState;
  attempt: number;
  attempts: number;
  nextTryAt: number | null;
  failedReason: string | null;
  progress?: number | Record<string, unknown> | null;
  createdAt: number;
  startedAt?: number | null;
  finishedAt: number | null;
  why?: string | null; // what a delayed or paused job waits on
  audit?: JobAudit[]; // newest last
}

export type JobState =
  | 'waiting'
  | 'paused'
  | 'delayed'
  | 'active'
  | 'cancelling' // cancelled while it ran: its worker has not stopped it yet
  | 'retrying'
  | 'failed'
  | 'cancelled'
  | 'completed';
export type JobAction = 'cancel' | 'pause' | 'resume' | 'run-now' | 'retry' | 'dismiss';

/** What was done to a job, a queue or a schedule, by whom ('agentlab' for itself). */
export interface JobAudit {
  at: number; // ms
  by: string;
  what: string;
  why?: string;
}

export type JobSourceKind = 'host' | 'agent' | 'companion' | 'hub';

/** A job on the Jobs page: where it runs and whether the viewer controls it (else its status only). */
export interface HubJob extends JobView {
  source: string;
  sourceLabel: string;
  kind: JobSourceKind;
  agent: string;
  owned: boolean;
}

export interface JobSource {
  key: string;
  label: string;
  kind: JobSourceKind;
  agent: string;
  owned: boolean;
  reachable: boolean;
}

export interface JobQueue {
  name: string;
  paused: boolean;
  counts: Record<string, number>;
  audit: JobAudit[];
  source: string;
  sourceLabel: string;
}

export interface JobSchedule {
  queue: string;
  name: string;
  title?: string; // what it does, in words
  job: string;
  last?: { at: number; ok: boolean; reason: string | null } | null; // its last run that ended (ms)
  pattern: string | null;
  every: number | null;
  tz: string | null;
  next: number | null; // ms
  paused: boolean;
  source: string;
  sourceLabel: string;
}

export interface JobsPage {
  sources: JobSource[];
  jobs: HubJob[];
  queues: JobQueue[];
  schedules: JobSchedule[];
  held?: HeldUpdate[]; // an admin's: updates the dependency job held back
}

/** An update held back: the dependency job's checks failed it, or it was rolled back after breaking a service. */
export interface HeldUpdate {
  name: string; // kind:name, npm:zod
  version: string;
  check: string;
  at: number; // ms
  rolledBack: boolean;
  error?: string; // its first error, in a sentence
  log?: string;
  retryAt?: number | null; // ms: the dependency job's next run
}

export interface DocketBoard {
  board: {
    id: string;
    key: string;
    name: string;
    kind: DocketBoardKind;
    description: string;
    role: DocketBoardRole;
    estimates: DocketEstimates;
    pipeline: DocketPipeline;
    linear: DocketLinear;
  };
  statuses: (DocketStatus & { count: number })[];
  labels: DocketLabel[];
  projects: DocketProject[];
  views: DocketView[];
  members: (DocketPerson & { role: DocketBoardRole })[];
  invites: { email: string; by: string; at: number }[]; // asked in by an @mention, for an owner to answer
  grants: { agent: string; owner: string; level: 'read' | 'work' }[];
  people: DocketPerson[]; // the cluster's people not on it, whom its owners can add ([] : not an owner)
  assignable: DocketAssignable[];
  companions: DocketCompanion[]; // the viewer's own, the ones their @mentions reach
  issues: DocketCard[];
  jobs: { issue: string; job: JobView }[]; // calls about its issues that wait on another try or ran out of them
  me: DocketPerson & { agents: string[] };
  repos: { agent: string; folder: string; github: string }[]; // in the viewer's agents' workspaces (owners only)
  repoFolder: string; // the one of them the board's repository names ('' : none set, or none of them)
  scale: number[]; // the estimate scale ([] : estimates are off)
  reactions: string[];
}

export type DocketAuthor = DocketActor | { kind: 'linear'; id: string; name: string };

export interface DocketComment {
  id: string;
  parent: string; // the thread's first comment ('' : it starts one)
  body: string;
  author: DocketAuthor;
  authorName: string;
  created: number;
  edited: number;
  deleted: boolean;
  reactions: { emoji: string; people: string[]; mine: boolean }[];
  mentions: string[];
  linear: boolean; // Linear has it
  resolved: number; // when its thread was resolved (0 : open); set on a thread's first comment
  resolvedBy: string; // their name
}

export interface DocketLogEntry {
  at: number;
  kind: string;
  by: string; // who, as a name
  from: string;
  to: string;
  detail: string;
}

/** A companion (or an agent) asked by an @mention: its run on the writer's agent. */
export interface DocketMentionRun {
  id: string;
  agent: string;
  companion: string;
  comment: string;
  state: 'queued' | 'started' | 'answered' | 'failed';
  thread: string;
  reason: string;
  asked: number;
  ended: number;
}

/** A relation, each both ways as Linear shows them; `issue` '' when the other end is only in Linear (read-only). */
export interface DocketRelation extends DocketIssueRef {
  id: string;
  type: 'blocks' | 'blocked_by' | 'related' | 'duplicate' | 'duplicated_by';
}

/** One issue whole. */
export interface DocketIssue {
  issue: DocketCard & { body: string; subscribed: boolean };
  comments: DocketComment[];
  history: DocketLogEntry[];
  relations: DocketRelation[];
  parentRef: DocketIssueRef | null; // its parent, also when only in Linear
  links: DocketLink[]; // newest first
  children: string[];
  mentions: DocketMentionRun[];
  jobs: JobView[];
}

export interface DocketNotice {
  id: number;
  issue: string; // identifier ('' : a board's, such as an invitation)
  board: string; // its key
  kind: 'mention' | 'reply' | 'assigned' | 'ask' | 'invite';
  by: string;
  comment: string;
  at: number;
  read: boolean;
}

export interface DocketInbox {
  unread: number;
  items: DocketNotice[];
}

/** A board's archived issues, last archived first; `linear`: Linear archived it, so it is unarchived there. */
export interface DocketArchived {
  issues: { id: string; identifier: string; title: string; at: number; by: string; linear: boolean }[];
}

/** Docket's MCP tools, and the sets the viewer's agents and companions have. */
export interface DocketTools {
  tools: { name: string; title: string; description: string; writes: boolean }[];
  agents: { agent: string; own: string[]; linked: boolean }[];
  companions: DocketCompanion[];
}

/** A Linear team a key sees, with its issues (archived ones aside). */
export interface DocketLinearTeam {
  id: string;
  key: string;
  name: string;
  issues: number;
}

/** A board made from a Linear team: its key, and the job of its first pull. */
export interface DocketImported {
  message: string;
  board: string;
  job: string;
}

/** What every Docket change answers: a word to toast, and the issue it changed. */
export interface DocketReply {
  message: string;
  issue: DocketCard | null;
  results?: DocketMoveResult[]; // move-issues' outcome per issue
}

/** One issue's outcome of a move to another board: moved, with its new key, or why it stayed. */
export interface DocketMoveResult {
  issue: string;
  moved: boolean;
  to: string;
  why: string;
}

/** A companion as its owner keeps it on the agent (GET /api/agents/<id>/companions): role, prompt, model, tools. */
export interface AgentCompanion {
  id: string;
  name: string;
  handle: string;
  role: string;
  prompt: string;
  model: 'default' | 'fast';
  tools: string[];
  connectors: string[];
  color: string;
  container: string; // its companion bot's container ('' : only T3 chats, asked by @mention)
  created: number;
  apps: string[]; // its bot's chat apps
}

export interface AgentCompanions {
  companions: AgentCompanion[];
  connectors: { name: string; what: string }[];
  own: string[]; // the Docket tools of the agent's own chats
}
