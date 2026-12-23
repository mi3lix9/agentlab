// What the hub reads of a companion's companion.db (reader.repository.ts does the reading): the shapes of what it
// shows, the limits, and how a row becomes one.
import {
  POLL_FIELDS,
  PULL_FIELDS,
  cardOutcome,
  cardResumesAt,
  cardTitle,
  fromColumns,
  type DecisionRow,
  type Label,
  type messages,
  type PollOption,
  type TaskStatus,
} from '@agentlab/platform/companion';
import { appOfId } from '@agentlab/core/chat-apps';
import type { Phase } from '@agentlab/core/companion-model';
import type { SentSource } from '@agentlab/core/sent-rules';
import { TaskKindFilter, TaskOutcome as TaskOutcomes, type Capabilities } from '@agentlab/core/hub-companions';
import {
  capabilities,
  FAILED_FOR_MS,
  NEEDS_TASK_PHASES,
  view,
  type Subject,
  type View,
} from '@/features/conversations/index.ts';
import { and, eq, gte, inArray, or, sql, type SQL } from 'drizzle-orm';
import { VACATION_DIGEST_VIA, VACATION_TEAM_VIA } from '@agentlab/core/vacation-rules';
import type { pollsTable as polls } from '@/features/posts/index.ts';
import type { pulls } from '@/features/reviews/index.ts';
import { LINES_SHOWN, schema } from '@/features/tasks/index.ts';

export { LINES_SHOWN };
export const TASKS_SHOWN = 300;
export const EVENTS_SHOWN = 600;
export const MESSAGES_SHOWN = 500;
export const POLLS_SHOWN = 20;

const { decisions, ledgerItems, tasks } = schema;

export type Json = Record<string, unknown>;

// A task card as the hub's pages take it (its times as ISO stamps, counts as '81/144') with its ledger and
// conversation.
export interface Task {
  id: string;
  title: string;
  kind: string;
  requester: string;
  status: string;
  waiting: string;
  outcome: string;
  started: string;
  ended: string;
  thread: string;
  slack: string;
  app: string; // the chat app its thread is in
  source: string;
  resumes_at: string;
  started_by: string;
  via: string;
  approved_by: string;
  party: string;
  phase: string;
  case_link: string;
  project: string;
  route_by: string;
  route_why: string;
  summary: string; // a long case, summarized ('' when none)
  copied: string; // '81/144': messages copied into the case's copy thread
  clearing: string; // '700/8685': an old copy thread being deleted
  items: Json[]; // its ledger, oldest first
  conversation: Json[]; // a case's thread as it stands in the chat app, oldest first
  capabilities: Capabilities; // what it can be asked to do
  view: View; // what kind of conversation it is and where it stands
  needs_you: boolean; // it waits on the owner or went wrong lately (conversations' needsYou, read by needsWhere)
}

export interface EventRow {
  at: number;
  kind: string | null;
  title: string | null;
  task: string | null;
  to: string | null;
  detail: string | null;
  ok: boolean;
}

// A message that went to a person or channel (the messages table), as Sent lists it.
export interface SentRow {
  at: number;
  source: SentSource;
  task: string | null;
  to: string;
  title: string;
  text: string;
  files: string[];
  link: string;
  ok: boolean;
}

// What the companion's database holds, newest first.
export interface Board {
  tasks: Task[];
  events: EventRow[]; // the activity feed: what happened, and the messages that went (a notice only when it did not)
  vacation: EventRow[]; // vacation mode's and the team watch's events, for their page (the feed carries none of them)
  sent: SentRow[];
  polls: Json[];
  pulls: Json[];
  decisions: DecisionRow[]; // on the owner now (one being acted on still counts), oldest first
  taskCount: number; // all its tasks, counted (`tasks` is the newest window)
}

export const EMPTY: Board = {
  tasks: [],
  events: [],
  vacation: [],
  sent: [],
  polls: [],
  pulls: [],
  decisions: [],
  taskCount: 0,
};

export type CaseShow = 'you' | 'open' | 'all';
export const TASK_KINDS = TaskKindFilter.options;
export type TaskKind = (typeof TASK_KINDS)[number];
export const TASK_OUTCOMES = TaskOutcomes.options;
export type TaskOutcome = (typeof TASK_OUTCOMES)[number];
export const OUTCOME: Record<Exclude<TaskOutcome, 'any'>, TaskStatus[]> = {
  done: ['done'],
  failed: ['failed'],
  working: ['working', 'waiting', 'paused'],
};

export interface Case extends Task {
  open: boolean;
  needs_you: boolean;
}

export interface CasePage {
  counts: Record<CaseShow, number>;
  cases: Case[];
  total: number;
}

export interface TaskCounts {
  kind: Record<TaskKind, number>;
  outcome: Record<TaskOutcome, number>;
  who: { name: string; count: number }[]; // everyone who asked, over every task: you ('') first, then by name
}

export interface TaskPage {
  counts: TaskCounts;
  tasks: Task[];
  total: number;
  page: number;
}

export const CARD = {
  id: tasks.id,
  title: tasks.title,
  headline: tasks.headline,
  closed: tasks.closed,
  kind: tasks.kind,
  requester: tasks.requester,
  status: tasks.status,
  waiting: tasks.waiting,
  outcome: tasks.outcome,
  createdMs: tasks.createdMs,
  endedMs: tasks.endedMs,
  threadId: tasks.threadId,
  chatLink: tasks.chatLink,
  channel: tasks.channel,
  source: tasks.source,
  resumesAtMs: tasks.resumesAtMs,
  startedBy: tasks.startedBy,
  via: tasks.via,
  approvedBy: tasks.approvedBy,
  party: tasks.party,
  phase: tasks.phase,
  caseLink: tasks.caseLink,
  project: tasks.project,
  routeBy: tasks.routeBy,
  routeWhy: tasks.routeWhy,
  summary: tasks.summary,
  copiedN: tasks.copiedN,
  copiedTotal: tasks.copiedTotal,
  clearingN: tasks.clearingN,
  clearingTotal: tasks.clearingTotal,
  case: tasks.case,
};

// A case: someone else's conversation with the companion.
// (and vacation mode's team looks and digests, which show on the same screen with a kind chip)
const CASES =
  or(inArray(tasks.party, ['colleague', 'errand']), inArray(tasks.via, [VACATION_TEAM_VIA, VACATION_DIGEST_VIA])) ??
  inArray(tasks.party, ['colleague', 'errand']);
const OPEN: Phase[] = ['working', 'waiting_owner', 'waiting_answer', 'paused'];

// What needs the owner, as SQL over the tasks table: conversations' needsYou says it for a task record and reads the same
// phases (NEEDS_TASK_PHASES) and window (FAILED_FOR_MS). A task whose phase asks them or stalled; a failed one for
// FAILED_FOR_MS after it ended (an old failure is history); an item waiting on them; a failed item or message that no
// later message to the same person made up for.
export function needsWhere(): SQL {
  const cutoff = Date.now() - FAILED_FOR_MS;
  const items = (state: string, ...more: SQL[]): SQL =>
    sql`${tasks.id} in (select ${ledgerItems.taskId} from ${ledgerItems} where ${ledgerItems.state} = ${state} ${sql.join(more, sql` `)})`;
  const waiting = items('awaiting_owner');
  const failedItem = items('failed', sql`and ${ledgerItems.updatedMs} >= ${cutoff}`);
  const unsent = sql`${tasks.id} in (select m.task from messages m where m.ok = 0 and m.at_ms >= ${cutoff}
    and not exists (select 1 from messages n where n.task = m.task and n."to" = m."to" and n.ok = 1 and n.id > m.id))`;
  const failed = and(eq(tasks.phase, 'failed'), gte(tasks.endedMs, cutoff));
  return or(inArray(tasks.phase, [...NEEDS_TASK_PHASES]), failed, waiting, failedItem, unsent) ?? waiting;
}

// The cases a filter shows: needs you (asking you, or an item waiting on you), open (also working, or its DM copy
// still being made or cleared), or all.
export function caseWhere(show: CaseShow): SQL {
  const waiting = sql`${tasks.id} in (select ${ledgerItems.taskId} from ${ledgerItems} where ${ledgerItems.state} = 'awaiting_owner')`;
  if (show === 'you') return and(CASES, needsWhere()) ?? CASES;
  if (show === 'open') {
    const filling = sql`${tasks.copiedN} != ${tasks.copiedTotal}`;
    const busy = or(sql`${tasks.clearingN} is not null`, filling);
    return and(CASES, or(inArray(tasks.phase, OPEN), waiting, busy)) ?? CASES;
  }
  return CASES;
}

export function caseless(a: string, b: string): number {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x < y ? -1 : x > y ? 1 : 0;
}

export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const iso = (ms: number | null): string => (ms ? new Date(ms).toISOString() : '');
const fraction = (n: number | null, total: number | null): string => (n === null ? '' : `${n}/${total ?? n}`);

// The case a task row holds (its JSON column), null for the owner's own task or a column that does not parse.
function caseOf(column: string | null): Subject['case'] {
  if (!column) return null;
  try {
    const parsed: unknown = JSON.parse(column);
    return typeof parsed === 'object' && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

// How a case's head is kept ('own', 'errand'), null when the row holds no case.
function caseHeadOf(column: string | null): { head: string } | null {
  const c = caseOf(column);
  if (!c) return null;
  const head = 'head' in c ? c.head : '';
  return { head: typeof head === 'string' ? head : '' };
}

// A task row as its card; `needs`: the row's needsWhere, read in the same select.
export function cardOf(
  r: Pick<typeof tasks.$inferSelect, keyof typeof CARD>,
  needs = false,
): Omit<Task, 'items' | 'conversation'> {
  const resumes = cardResumesAt(r);
  return {
    id: r.id,
    title: cardTitle(r),
    kind: r.kind,
    requester: r.requester,
    status: r.status,
    waiting: r.waiting,
    outcome: cardOutcome(r),
    started: iso(r.createdMs),
    ended: iso(r.endedMs),
    thread: r.threadId,
    slack: r.chatLink,
    app: appOfId(r.channel ?? '') ?? 'slack',
    source: r.source,
    resumes_at: resumes === null ? '' : String(resumes),
    started_by: r.startedBy,
    via: r.via,
    approved_by: r.approvedBy,
    party: r.party,
    phase: r.phase,
    case_link: r.caseLink,
    project: r.project,
    route_by: r.routeBy,
    route_why: r.routeWhy,
    summary: r.summary,
    copied: fraction(r.copiedN, r.copiedTotal),
    clearing: fraction(r.clearingN, r.clearingTotal),
    capabilities: capabilities({ status: r.status, case: caseOf(r.case) }),
    view: view({
      kind: r.kind,
      via: r.via,
      case: caseHeadOf(r.case),
      party: r.party,
      phase: r.phase,
    }),
    needs_you: needs,
  };
}

export function eventRow(e: {
  at: number;
  kind: string | null;
  title: string | null;
  task: string | null;
  to: string | null;
  detail: string | null;
  ok: number | boolean;
}): EventRow {
  return {
    at: e.at,
    kind: e.kind,
    title: e.title,
    task: e.task,
    to: e.to,
    detail: e.detail,
    ok: Boolean(e.ok),
  };
}

const REFUSED: [RegExp, string][] = [
  [/channel_not_found|not_in_channel/, 'the companion isn’t in that chat'],
  [/is_archived/, 'that chat is archived'],
  [/rate_?limited/, 'the chat app asked it to slow down'],
];
const refusedWords = (why: string): string => REFUSED.find(([code]) => code.test(why))?.[1] ?? why;

// A message as a line of the activity feed: its title, who it went to and what it said beyond that; a failed one says why.
export function sentEvent(m: typeof messages.$inferSelect): EventRow {
  return {
    at: m.at,
    kind: 'sent',
    title: m.title,
    task: m.task,
    to: m.to,
    detail: (m.ok || !m.why ? (m.text === m.title ? '' : m.text) : refusedWords(m.why)).slice(0, 4000),
    ok: m.ok,
  };
}

export function sentRow(m: typeof messages.$inferSelect): SentRow {
  return {
    at: m.at,
    source: m.source,
    task: m.task,
    to: m.to,
    title: m.title,
    text: m.text,
    files: m.files,
    link: m.link,
    ok: m.ok,
  };
}

export function pollRecord(p: typeof polls.$inferSelect, options: PollOption[]): Json {
  return { ...fromColumns(POLL_FIELDS, p), options, id: p.id, task: p.task, open: Boolean(p.open), closes: p.closes };
}

export function pullRecord(p: typeof pulls.$inferSelect, labels: Label[]): Json {
  return { ...fromColumns(PULL_FIELDS, p), labels, id: p.id, repo: p.repo, number: p.number, updated: p.updated };
}

export function decisionRow(r: typeof decisions.$inferSelect): DecisionRow {
  return {
    id: r.id,
    kind: r.kind,
    state: r.state,
    at: r.atMs,
    title: r.title,
    body: r.body,
    who: r.who,
    task: r.taskId ?? '',
    yes: r.yes,
    no: r.no,
    result: r.result,
    change: r.change,
  };
}
