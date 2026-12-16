import type { Board as DocketBoard, IssueCard as DocketCard, Status as DocketStatus } from '@agentlab/core/docket';
import type { JobView } from '@agentlab/core/jobs';
import {
  addDays,
  byPosition,
  dueState,
  haltLine,
  isClosedType,
  isHalting,
  isMineCard,
  isRunning,
  myAgent,
  priorityRank,
  queuedSince,
  runHeld,
  runNote,
  stageLabel,
  STILL_RUNNING,
  stuckQueued,
  waitLine,
  ymd,
  type BulkValues,
  type Me,
} from './docket';
import { ago, dayMonth, reasonLine, weekday } from '@/shared/utils/format';
import { DAY_MS } from '@/shared/utils/time-units';

// The person's To do: their issues and their agents' as a few status sections (Needs you first), each row a ring that
// says where it stands and one line about it, and the hand-off to their agent.

/** What a row's ring draws: open an empty circle, started a still partial ring, working a spinning one, you and stuck
 * a whole ring in their tone, done a filled check, canceled a filled cross. */
export type TodoRing = 'open' | 'started' | 'working' | 'you' | 'stuck' | 'done' | 'canceled';

/** A row's line under its title: `lead` in bold before the rest ("Needs you · approve the plan"). */
export interface TodoLine {
  ring: TodoRing;
  lead: string;
  rest: string;
  tone: '' | 'warn' | 'bad';
}

export type TodoSectionKey = 'you' | 'progress' | 'todo' | 'backlog' | 'done';

export const TODO_TITLE: Record<TodoSectionKey, string> = {
  you: 'Needs you',
  progress: 'In progress',
  todo: 'To do',
  backlog: 'Backlog',
  done: 'Done',
};

// what the person is asked, after "Needs you"
const ASK_LINE: Record<NonNullable<DocketCard['ask']>['kind'], string> = {
  plan: 'approve the plan',
  merge: 'OK the merge',
  start: 'say Start',
  stop: 'stop the run?',
  question: 'a question',
  stalled: 'its chat went quiet',
};

const join = (...parts: string[]) => parts.filter(Boolean).join(' · ');
const firstLine = (s: string, max = 80) => {
  const line = reasonLine(s);
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** When it is due, as a hint: "Due today", "By tomorrow", "By Thu" within the week, "By Dec 12" later, "Overdue · Mon"
 * once passed. `today` is YYYY-MM-DD. */
export function dueHint(due: string, today: string): string {
  if (!due) return '';
  if (due < today) return `Overdue · ${due >= addDays(today, -6) ? weekday(due) : dayMonth(due)}`;
  if (due === today) return 'Due today';
  if (due === addDays(today, 1)) return 'By tomorrow';
  return `By ${due <= addDays(today, 6) ? weekday(due) : dayMonth(due)}`;
}

/** Where a card stands, as its ring and line. `job` is a call about it that ran out of tries. */
export function todoLine(
  card: DocketCard,
  status: Pick<DocketStatus, 'type' | 'role' | 'name'> | undefined,
  now: number,
  job?: Pick<JobView, 'title' | 'failedReason' | 'state'>,
): TodoLine {
  const pr = card.pr ? `PR #${card.pr.number}` : '';
  if (status && isClosedType(status.type)) {
    const canceled = status.type === 'canceled';
    const lead = canceled ? 'Canceled' : card.stage === 'merged' ? 'Merged' : 'Done';
    return { ring: canceled ? 'canceled' : 'done', lead, rest: join(pr, ago(card.entered, now)), tone: '' };
  }
  if (card.waitsOn === 'you') {
    const ask = card.ask
      ? card.ask.kind === 'question'
        ? firstLine(card.ask.text)
        : join(ASK_LINE[card.ask.kind], card.ask.kind === 'merge' ? pr : '')
      : card.stage === 'merge_ok'
        ? join('merge it on GitHub', pr)
        : firstLine(card.note);
    return { ring: 'you', lead: 'Needs you', rest: ask, tone: 'warn' };
  }
  if (card.waitsOn === 'stuck' || card.stage === 'failed') {
    if (card.halt?.state === 'stuck') return { ring: 'stuck', lead: 'Stuck', rest: STILL_RUNNING, tone: 'bad' };
    if (isHalting(card)) return { ring: 'stuck', lead: 'Failing…', rest: haltLine(card), tone: 'bad' };
    if (stuckQueued(card)) return { ring: 'stuck', lead: 'Hasn’t started', rest: queuedSince(card, now), tone: 'bad' };
    const rest =
      card.stage === 'failed' ? firstLine(card.note) : card.linear.synced === 'error' ? 'Linear did not sync' : '';
    return { ring: 'stuck', lead: card.stage === 'failed' ? 'Failed' : 'Stuck', rest, tone: 'bad' };
  }
  if (job?.state === 'failed')
    return { ring: 'stuck', lead: 'Failed', rest: firstLine(job.failedReason ?? job.title), tone: 'bad' };
  if (card.waitsOn === 'someone') return { ring: 'started', lead: '', rest: join('Waiting on someone', pr), tone: '' };
  if (isHalting(card)) return { ring: 'working', lead: 'Stopping…', rest: haltLine(card), tone: '' };
  // a run held in the queue (a usage limit, a busy agent) is not working: its ring holds still
  if (isRunning(card)) {
    const ring = runHeld(card) ? 'started' : 'working';
    return { ring, lead: '', rest: firstLine(runNote(card, now)) || join(stageLabel(card.stage), pr), tone: '' };
  }
  const agent = card.assignee?.kind === 'agent' ? card.assigneeName || card.assignee.agent : '';
  // handed to an agent in Ready: its run is starting, or waits for a free slot (its wait or note says why)
  if (agent && status?.role === 'ready') {
    const waits = waitLine(card, now) || firstLine(card.note);
    return waits
      ? { ring: 'started', lead: '', rest: waits, tone: '' }
      : { ring: 'working', lead: '', rest: `Starting · ${agent}`, tone: '' };
  }
  const today = ymd(new Date(now));
  const started = status?.type === 'started';
  return {
    ring: started ? 'started' : 'open',
    lead: '',
    rest: join(dueHint(card.due, today), agent ? `With ${agent}` : started ? status.name : '', card.identifier),
    tone: dueState(card.due, today) === 'overdue' ? 'bad' : '',
  };
}

/** Whether an agent runs it right now, as To do's spinning ring says: the counts on the board use it too. */
export const agentRunning = (
  card: DocketCard,
  status: Pick<DocketStatus, 'type' | 'role' | 'name'> | undefined,
  job?: Pick<JobView, 'title' | 'failedReason' | 'state'>,
) => todoLine(card, status, 0, job).ring === 'working';

/** The section a card shows in: Needs you (asks, stuck runs and failed calls), else by its status's type; a run under
 * way is In progress wherever its status is. */
export function todoSection(
  card: DocketCard,
  status: Pick<DocketStatus, 'type' | 'role'> | undefined,
  failed: boolean,
): TodoSectionKey {
  const closed = !!status && isClosedType(status.type);
  if (!closed && (card.waitsOn === 'you' || card.waitsOn === 'stuck' || card.stage === 'failed' || failed))
    return 'you';
  if (closed) return 'done';
  if (isRunning(card) || status?.type === 'started') return 'progress';
  if (status?.role === 'ready' && card.assignee?.kind === 'agent') return 'progress';
  return status?.type === 'backlog' ? 'backlog' : 'todo';
}

/** Whether a card is the person's to see here: theirs or their agents', no one's yet, or waiting on them. */
export const isTodo = (card: DocketCard, me: Pick<Me, 'email' | 'agents'>) =>
  (card.assignee === null && !card.linearAssignee) || isMineCard(card, me) || card.waitsOn === 'you';

/** How long Done keeps an issue in sight. */
export const RECENT_DAYS = 7;

export interface TodoSection {
  key: TodoSectionKey;
  title: string;
  cards: DocketCard[];
  status: DocketStatus | undefined; // the first status of its kind, for its icon
}

const dueFirst = (a: DocketCard, b: DocketCard) =>
  (a.due || '9999').localeCompare(b.due || '9999') ||
  priorityRank(a.priority) - priorityRank(b.priority) ||
  byPosition(a, b);

const ORDER: Record<TodoSectionKey, (a: DocketCard, b: DocketCard) => number> = {
  you: (a, b) => (b.ask?.at ?? b.updated) - (a.ask?.at ?? a.updated),
  progress: (a, b) => b.updated - a.updated,
  todo: dueFirst,
  backlog: dueFirst,
  done: (a, b) => b.entered - a.entered,
};

/** The sections in their order, empty ones left out, each sorted: Needs you newest ask first, In progress latest
 * change first, To do and Backlog by due date then priority, Done (the last RECENT_DAYS only) latest first. */
export function todoSections(
  cards: DocketCard[],
  statuses: DocketStatus[],
  me: Pick<Me, 'email' | 'agents'>,
  failed: ReadonlySet<string>,
  now: number,
): TodoSection[] {
  const statusOf = new Map(statuses.map((s) => [s.id, s]));
  const since = now - RECENT_DAYS * DAY_MS;
  const keys = Object.keys(TODO_TITLE) as TodoSectionKey[];
  const by = new Map<TodoSectionKey, DocketCard[]>(keys.map((k) => [k, []]));
  for (const c of cards) {
    if (!isTodo(c, me)) continue;
    const key = todoSection(c, statusOf.get(c.status), failed.has(c.id));
    if (key === 'done' && c.entered < since) continue;
    by.get(key)?.push(c);
  }
  const typeOf: Record<TodoSectionKey, DocketStatus['type'] | ''> = {
    you: '',
    progress: 'started',
    todo: 'unstarted',
    backlog: 'backlog',
    done: 'completed',
  };
  return keys
    .map((key) => ({
      key,
      title: TODO_TITLE[key],
      cards: (by.get(key) ?? []).toSorted(ORDER[key]),
      status: statuses.find((s) => s.type === typeOf[key]),
    }))
    .filter((s) => s.cards.length > 0);
}

/** What handing a card to the person's agent changes: the agent as its assignee and, from a Backlog status, the
 * board's Ready status so its run starts. Null when they have no agent on this board. */
export function handOff(
  card: DocketCard,
  d: Pick<DocketBoard, 'assignable' | 'me'> & { statuses: Pick<DocketStatus, 'id' | 'role'>[] },
): BulkValues | null {
  const agent = myAgent(d);
  if (!agent) return null;
  const role = d.statuses.find((s) => s.id === card.status)?.role;
  const ready = d.statuses.find((s) => s.role === 'ready');
  return { assignee: { kind: 'agent', agent }, ...(role === 'backlog' && ready ? { status: ready.id } : {}) };
}

/** handOff over several cards, as few bulk changes as it takes (the ones in Backlog also move into Ready). */
export function handOffAll(
  cards: DocketCard[],
  d: Pick<DocketBoard, 'assignable' | 'me'> & { statuses: Pick<DocketStatus, 'id' | 'role'>[] },
): { ids: string[]; values: BulkValues }[] {
  const out = new Map<string, { ids: string[]; values: BulkValues }>();
  for (const c of cards) {
    const values = handOff(c, d);
    if (!values) continue;
    const key = JSON.stringify(values);
    const group = out.get(key) ?? { ids: [], values };
    group.ids.push(c.id);
    out.set(key, group);
  }
  return [...out.values()];
}

/** Whether the swipe's Agent action is offered on a card: an open one not on an agent yet. */
export const canHandOff = (card: DocketCard, status: Pick<DocketStatus, 'type'> | undefined) =>
  card.assignee?.kind !== 'agent' && !(status && isClosedType(status.type));
