// Writes what the hub shows (@agentlab/platform/companion's tables): heartbeat, task cards (what changed with more than
// their task; a task's own change writes its card with it, state.save), polls, decisions, open pull requests. (A case's
// thread lines are the mirror's, written as they change; each chat app's connection is the channels service's.)
import {
  closedLine,
  type DecisionRow,
  type PollRow,
  type PullRow,
  type TaskStatus,
} from '@agentlab/platform/companion';
import type { Phase } from '@agentlab/core/companion-model';
import { chat } from '@/features/channels/index.ts';
import { COMP, config, isOwner, mode } from '@/core/companion-config.ts';
import {
  TasksService,
  decisions,
  ledger,
  machine,
  reviewOf,
  state,
  writeCards,
  type CardRow,
  type Shown,
  type Task,
} from '@/features/tasks/index.ts';
import { mirror, vacationReply } from '@/features/cases/index.ts';
import { PostsService, polls } from '@/features/posts/index.ts';
import { ReviewsPullsService, reviewing as reviews } from '@/features/reviews/index.ts';
import { useService } from '@/core/companion-runtime.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';

let writing: Promise<void> = Promise.resolve(); // one publish at a time; the next waits for it
let lastMode: string | null = null;
let lastDecisions = ''; // the decisions as last written

// The hub's coarse status of each phase (machine's PHASES).
export const STATUS: Readonly<Record<Phase, TaskStatus>> = {
  working: 'working',
  waiting_owner: 'waiting',
  waiting_answer: 'waiting',
  paused: 'paused',
  answered: 'done',
  nothing_to_do: 'done',
  stopped: 'stopped',
  failed: 'failed',
};

// The task card's word for each decision a ledger item can be (the hub reads these words).
export const WAITING: Readonly<Record<string, string>> = {
  approval: 'approval',
  login: 'login',
  edit: 'post',
  post: 'post',
  reply: 'send',
};

// Forget the last beat's mode and decisions (a test's fresh start). Exported for tests.
export function reset(): void {
  lastMode = null;
  lastDecisions = '';
}

// What the owner is asked for: the first item waiting on them, else an answer to the agent's question.
function waiting(t: Task): string {
  const first = ledger.pending(t)[0];
  if (first) {
    const kind = decisions.kindOf(first);
    return kind ? (WAITING[kind] ?? '') : '';
  }
  return t.phase === 'waiting_answer' ? 'answer' : '';
}

// A person's name and a message's link in their app; a row of an app not attached any more shows the bare id, no link.
function nameOf(uid: string): string {
  return chat.attached(uid) ? chat.name(uid) : uid;
}

function linkOf(channel: string, ts: string): string {
  return ts && chat.attached(channel) ? chat.link(channel, ts) : '';
}

export function card(k: string, t: Task): Shown {
  const phase = t.phase ?? machine.phaseOf(t);
  const poll = state.polls[t.poll ?? ''];
  const pollOpen = poll?.state === 'open';
  let status = STATUS[phase];
  if (status === 'done' && pollOpen) status = 'working';
  const closed = closedLine(t.closed);
  const signin = phase === 'paused' && machine.paused(t)?.why === 'signin';
  let outcome = closed || machine.outcome(t).replaceAll('_', ' ');
  if (phase === 'paused') {
    const why = machine.paused(t)?.why;
    outcome = signin
      ? 'Waiting for you to sign in again'
      : why === 'slot'
        ? 'Waiting for a free slot'
        : 'Paused for the usage limit';
  }
  const p = machine.party(t);
  const a = t.audit;
  const by = a?.by ?? '';
  const askedBy = reviewOf(t).asked_by ?? [];
  const requester = askedBy.length
    ? askedBy.map((u) => nameOf(u)).join(', ')
    : p.kind !== 'owner'
      ? nameOf(p.user)
      : '';
  const c = t.case;
  const [copiedN, copiedTotal] = t.mirror ? mirror.progress(t) : [null, null];
  const clear = t.mirror?.clearing;
  const said = poll && pollOpen ? polls.summary(poll) : outcome;
  return {
    id: k,
    phase,
    kind: p.kind === 'errand' ? 'errand' : Object.keys(reviewOf(t)).length ? 'review' : 'task',
    requester,
    status,
    waiting: status === 'waiting' ? waiting(t) : signin ? 'signin' : '', // paused: 'signin' waits for the owner too
    outcome: closed && said === closed ? '' : said, // the closing line is the row's own `closed`
    chatLink: linkOf(t.channel || '', t.thread_ts || ''),
    caseLink: c ? linkOf(c.private.ch, c.private.ts) : '', // where the owner steers it
    startedBy: by && !isOwner(by) ? nameOf(by) : '',
    via: a?.via ?? '',
    approvedBy: a?.approved_by ? nameOf(a.approved_by) : '',
    copiedN,
    copiedTotal,
    clearingN: clear ? clear.done : null,
    clearingTotal: clear ? clear.total : null,
  };
}

// Publish now: what changed since the last publish is written (the rows are compared with what was written).
export async function now(): Promise<void> {
  const next = writing.then(publish);
  writing = next.catch(() => {});
  await next;
}

// The heartbeat first, on its own (its mtime is the container's healthcheck, so a row that fails to build never stops
// it); then the rows, gathered and written with no await between (so no other work changes them halfway).
async function publish(): Promise<void> {
  await heartbeat();
  const [cards, pollCards, decisionRows, pulls] = gather();
  writeCards(cards);
  useService(PostsService, (s) => s.polls(pollCards));
  const decided = JSON.stringify(decisionRows);
  if (decided !== lastDecisions) {
    useService(TasksService, (r) => r.decisions(decisionRows));
    lastDecisions = decided;
  }
  useService(ReviewsPullsService, (s) => s.replace(pulls));
}

async function heartbeat(): Promise<void> {
  const m = mode();
  if (lastMode && m !== lastMode) {
    const label = config.ALL_MODES.find((o) => o.value === m)?.label ?? m;
    COMP.event('settings', `Mode is now ${label}`, { detail: `${lastMode} -> ${m}` });
  }
  lastMode = m;
  const agentUp = await t3.agentUp(); // the hub shows whether it reaches the agent's T3 ('agent' is its name)
  COMP.heartbeat({
    connected: chat.connected(),
    app: chat.home(),
    apps: [...chat.KEYS],
    connections: chat.connections(),
    mode: m,
    workspace: chat.workspace(),
    channels: chat.channels(),
    people: chat.colleagues(),
    zone: vacationReply.zone(),
    github: reviews.heartbeat(),
    agent_up: agentUp,
  });
}

// Every row the hub shows (task cards, ledger items, polls, decisions, pull requests); the newest 300 cards.
function gather(): [CardRow[], PollRow[], DecisionRow[], PullRow[]] {
  const cards = Object.entries(state.tasks).map(([k, t]): CardRow => {
    const { phase: _phase, ...shown } = card(k, t); // the record's own phase column is the one written
    return shown;
  });
  const pollCards = Object.values(state.polls)
    .filter((p) => chat.attached(p.channel)) // its votes and voters live in its app
    .map((p) => polls.card(p));
  return [cards, pollCards, decisions.rows(), reviews.rows(card)];
}
