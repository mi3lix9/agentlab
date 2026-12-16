import type {
  Actor as DocketActor,
  Board as DocketBoard,
  BoardKind as DocketBoardKind,
  BoardRole as DocketBoardRole,
  BoardSummary as DocketBoardSummary,
  HistoryEntry as DocketLogEntry,
  IssueCard as DocketCard,
  LinearState as DocketLinear,
  Priority as DocketPriority,
  Relation as DocketRelation,
  Stage as DocketStage,
  Status as DocketStatus,
  StatusRole as DocketRole,
  Waits as DocketWaits,
} from '@agentlab/core/docket';
import { actorKey as keyOf, compareStatuses, isClosedType, priorityRank } from '@agentlab/core/docket-rules';
import { ago, capitalize, plural, span, thousands, upcoming } from '@/shared/utils/format';

// Docket's rules, as core has them for the backends too.
export {
  isClosedType,
  namesBoard,
  priorityRank,
  roleAtLeast,
  shownFileUrl,
  STATUS_TYPES,
  TYPED_IDENTIFIER as IDENTIFIER,
  UPLOAD_MAX,
} from '@agentlab/core/docket-rules';

// Docket's pure logic: statuses and their marks, priorities, who an issue is for, filters, list grouping and sorting,
// the optimistic move the board shows before Docket answers, @mentions, relations, due dates and the history's lines.

type Ordered = Pick<DocketStatus, 'type' | 'position'> & { name?: string };

/** Statuses as Linear shows them: by type, then their position within it. */
export const orderStatuses = <S extends Ordered>(list: S[]): S[] => [...list].toSorted(compareStatuses);

export type StatusShape = 'dashed' | 'empty' | 'pie' | 'check' | 'cross';

/** How a status's icon looks: backlog dashed, unstarted empty, started a pie (review further along), completed a
 * check, canceled a cross. */
export function statusMark(s: Pick<DocketStatus, 'type' | 'role'>): { shape: StatusShape; fill: number } {
  switch (s.type) {
    case 'backlog':
      return { shape: 'dashed', fill: 0 };
    case 'unstarted':
      return { shape: 'empty', fill: 0 };
    case 'started':
      return { shape: 'pie', fill: s.role === 'review' ? 0.75 : 0.5 };
    case 'completed':
      return { shape: 'check', fill: 1 };
    default:
      return { shape: 'cross', fill: 1 };
  }
}

/** What a status's role means, under its column's name. */
export const ROLE_MEANS: Record<DocketRole, string> = {
  backlog: '',
  ready: 'Agents start what is assigned to them here',
  working: 'Agents work here',
  review: 'Pull requests in review',
  done: '',
  canceled: '',
};

/** The picker's order, Linear's: No priority, Urgent, High, Medium, Low. */
export const PRIORITIES: DocketPriority[] = [0, 1, 2, 3, 4];
export type Priority = DocketPriority;
export const PRIORITY_LABEL: Record<Priority, string> = {
  0: 'No priority',
  1: 'Urgent',
  2: 'High',
  3: 'Medium',
  4: 'Low',
};

const STAGE_LABEL: Record<DocketStage, string> = {
  queued: 'Queued',
  planning: 'Planning',
  plan_ok: 'Plan ready',
  working: 'Working',
  pr_open: 'PR open',
  reviewing: 'In review',
  fixing: 'Fixing review notes',
  merge_ok: 'Ready to merge',
  merging: 'Merging',
  merged: 'Merged',
  blocked: 'Blocked',
  stopping: 'Stopping…',
  stopped: 'Stopped',
  failed: 'Failed',
};
export const stageLabel = (s: DocketStage | null) => (s ? STAGE_LABEL[s] : '');

// the stages where a run is under way (the agent's, or waiting on a step of it)
const RUNNING = new Set<DocketStage>([
  'queued',
  'planning',
  'plan_ok',
  'working',
  'pr_open',
  'reviewing',
  'fixing',
  'merge_ok',
  'merging',
  'blocked',
]);
export const isRunning = (c: Pick<DocketCard, 'stage'>) => c.stage !== null && RUNNING.has(c.stage);

type Queued = Pick<DocketCard, 'stage' | 'note' | 'wait' | 'waitsOn' | 'assignee' | 'assigneeName'>;

const agentWord = (c: Pick<DocketCard, 'assignee' | 'assigneeName'>) =>
  (c.assignee?.kind === 'agent' ? c.assigneeName || c.assignee.agent : '') || 'its agent';

/** A queued run nothing holds any more, in words: its agent never took it up. */
export const QUEUED_STUCK = 'Hasn’t started · try again';

/** A queued run nothing holds any more. */
export const stuckQueued = (c: Pick<DocketCard, 'stage' | 'waitsOn'>) => c.stage === 'queued' && c.waitsOn === 'stuck';

/** Since when, where Try again sits beside it: "queued 12 min ago". */
export const queuedSince = (c: Pick<DocketCard, 'ran' | 'updated'>, now: number) =>
  `queued ${ago(c.ran ?? c.updated, now)}`;

/** Why a queued run, or a start waiting for a slot, has not started, with a time when there is one; '' when nothing
 * names why. */
export function waitLine(c: Pick<DocketCard, 'wait' | 'assignee' | 'assigneeName' | 'stage'>, now: number): string {
  const w = c.wait;
  if (!w) return '';
  // a running run's chat held by the limit: the run is paused, not waiting to start
  if (w.why === 'usage' && c.stage && c.stage !== 'queued') {
    if (!w.until) return 'Paused: usage limit, carries on when it resets';
    return w.until > now
      ? `Paused: usage limit, carries on at ${upcoming(w.until, now)}`
      : 'Paused: usage limit reset, carrying on';
  }
  if (w.why === 'usage') {
    if (!w.until) return 'Waiting for usage · starts when it resets';
    return w.until > now ? `Waiting for usage · starts ${upcoming(w.until, now)}` : 'Starting · usage reset';
  }
  if (w.why === 'slot')
    return `Waiting for a free slot · ${w.ahead ? `${plural(w.ahead, 'run')} ahead` : 'next in line'}`;
  return `Waiting for ${agentWord(c)} to come back online`;
}

/** Where its run stands, in words: a queued run says what it waits for (the agent's own note, "attempt N", says
 * nothing until a retry). */
export function runNote(c: Queued, now = Date.now()): string {
  if (c.stage !== 'queued' && c.wait) return waitLine(c, now) || c.note;
  if (c.stage === 'queued') {
    if (c.waitsOn === 'stuck') return QUEUED_STUCK;
    const waits = waitLine(c, now);
    if (waits) return waits;
  }
  const attempt = c.stage === 'queued' ? /^attempt (\d+)$/.exec(c.note.trim()) : null;
  if (!attempt) return c.note;
  if (Number(attempt[1]) > 1) return `Queued · attempt ${attempt[1]}`;
  return `Queued · waiting for ${agentWord(c)} to start it`;
}

/** How a live run is held: paused while it waits for something that will pass, stuck when nothing will. */
export function runHeld(c: Queued): 'paused' | 'stuck' | undefined {
  if (c.stage !== 'queued') return c.wait?.why === 'usage' ? 'paused' : undefined;
  if (c.waitsOn === 'stuck') return 'stuck';
  return c.wait ? 'paused' : undefined;
}

/** What a stage's colour means: steel while it runs, amber where it waits on you, coral broken, green merged. */
export function stageTone(c: DocketCard): 'info' | 'warn' | 'bad' | 'ok' | 'idle' {
  if (c.waitsOn === 'you') return 'warn';
  if (c.stage === 'failed' || c.waitsOn === 'stuck' || c.halt?.state === 'stuck') return 'bad';
  if (c.stage === 'merged') return 'ok';
  return isRunning(c) || isHalting(c) ? 'info' : 'idle';
}

/** A stopping or failed run whose T3 chats are being stopped: T3 has not been seen to settle them yet. */
export const isHalting = (c: Pick<DocketCard, 'halt'>) =>
  c.halt?.state === 'requesting' || c.halt?.state === 'confirming';

/** A stopping or failed run whose T3 chat would not stop. */
export const STILL_RUNNING = 'Still running in T3 — couldn’t stop it';

/** Its run's stage in words, never "Stopped" or "Failed" before T3 was seen to stop its chats. */
export function runLabel(c: Pick<DocketCard, 'stage' | 'halt'>): string {
  if (c.halt?.state === 'stuck') return STILL_RUNNING;
  if (isHalting(c)) return c.stage === 'failed' ? 'Failing…' : 'Stopping…';
  return stageLabel(c.stage);
}

// What the agent saw when T3 did not stop a chat, in plain words (matched within its report)
const T3_REFUSALS: [string, string][] = [
  ['runtime_mode_escalation_denied', 'T3 refused: the chat runs in auto mode'],
  ['did not answer in time', 'T3 didn’t answer'],
  ['still shows running', 'T3 still showed it running'],
  ['did not reach', 'The stop didn’t reach the agent'],
];

/** Why a run's chat is not stopped, in plain words; the raw reason belongs in a tooltip. */
export function haltWhy(why: string): string {
  return T3_REFUSALS.find(([code]) => why.includes(code))?.[1] ?? 'T3 refused to stop it';
}

/** What a stopped or failed run's T3 chats are doing, read from its halt ('' : nothing to say). */
export function haltLine(c: Pick<DocketCard, 'halt'>): string {
  const halt = c.halt;
  if (halt?.state === 'requesting')
    return halt.why ? `${haltWhy(halt.why)} — sending another stop…` : 'Sending T3 the stop…';
  if (halt?.state === 'confirming') return 'Stop sent — waiting for T3 to confirm.';
  if (halt?.state === 'stuck') return `${haltWhy(halt.why)} — stop it in T3 yourself.`;
  return '';
}

/** Where Resume takes a failed or stopped run, as its button says (Docket's RESUME_WORDS). */
export const RESUME_LABEL: Record<Exclude<DocketCard['resume'], ''>, string> = {
  plan: 'Resume · back to the plan',
  approved: 'Resume · back to work',
  review: 'Resume · review again',
};

export const WAITS_LABEL: Record<Exclude<DocketWaits, ''>, string> = {
  you: 'Needs you',
  someone: 'Waiting on someone',
  stuck: 'Stuck',
};

export const STEPS = ['Plan', 'Work', 'PR', 'Review', 'Merge'] as const;

/** Which step of Plan → Work → PR → Review → Merge the run is on (5: all done, -1: not started). A side stage keeps
 * the step its card had reached, read from what it has. */
export function stepOf(c: Pick<DocketCard, 'stage' | 'pr'>): number {
  switch (c.stage) {
    case 'queued':
    case 'planning':
    case 'plan_ok':
      return 0;
    case 'working':
      return 1;
    case 'pr_open':
      return 2;
    case 'reviewing':
    case 'fixing':
      return 3;
    case 'merge_ok':
    case 'merging':
      return 4;
    case 'merged':
      return 5;
    case null:
      return -1;
    default:
      return c.pr ? 3 : 1;
  }
}

/** How long it has sat in its status, in its largest unit: "3 d", "5 h", "12 min". */
export const ageIn = (c: DocketCard, now: number) =>
  span(now - c.entered)
    .split(' ')
    .slice(0, 2)
    .join(' ');

/** The issue `ref` names: its id or its identifier (ENG-12, any case). */
export const findCard = (cards: DocketCard[], ref: string | null) =>
  ref === null ? undefined : cards.find((c) => c.id === ref || c.identifier.toLowerCase() === ref.toLowerCase());

/** The board with the older closed issues paged in after its own (its own copy wins; an archived one stays off). */
export function withOlder(d: DocketBoard, older: DocketCard[]): DocketBoard {
  if (!older.length) return d;
  const have = new Set(d.issues.map((c) => c.id));
  const more = older.filter((c) => !have.has(c.id) && !c.archived);
  return more.length ? { ...d, issues: [...d.issues, ...more] } : d;
}

// --- files (core's docket-rules: UPLOAD_MAX, shownFileUrl) -----------------------------------------------------------

/** What the file picker offers; Docket knows a file by its bytes, and says so when it is none of these. */
export const UPLOAD_ACCEPT =
  'image/png,image/jpeg,image/gif,image/webp,image/avif,image/heic,image/heif,.heic,application/pdf';

// --- roles -----------------------------------------------------------------------------------------------------------

export const ROLE_LABEL: Record<DocketBoardRole, string> = { owner: 'Owner', member: 'Member', viewer: 'Viewer' };

/** What deleting a board takes with it, a sentence each (`issues` unknown: every issue on it). */
export function deleteLines(b: { name: string; kind: DocketBoardKind; linear: boolean; issues?: number }): string[] {
  const what =
    b.issues === undefined
      ? 'every issue, comment and attachment on it'
      : b.issues === 0
        ? 'its statuses, labels and views'
        : b.issues === 1
          ? 'its 1 issue and all its comments and attachments'
          : `its ${thousands(b.issues)} issues and all their comments and attachments`;
  return [
    `${b.name} goes for good, and with it ${what}.`,
    b.kind === 'team' ? 'So do its members, invitations and agents’ access.' : 'So does its agents’ access.',
    ...(b.linear ? ['Nothing is deleted in Linear: the board’s sync link is dropped.'] : []),
    'This can’t be undone.',
  ];
}

export const ROLE_HELP: Record<DocketBoardRole, string> = {
  owner: 'Changes the board, its members and settings',
  member: 'Creates, edits and moves issues',
  viewer: 'Reads and comments',
};

// --- who an issue is for ---------------------------------------------------------------------------------------------

/** One string per actor, as Docket keys them: person:<email>, agent:<id>, agent:<id>/<companion>. */
export const actorKey = (a: DocketActor | null): string => (a ? keyOf(a) : '');

/** The viewer as the board's words need them: their address and their own agents. */
export interface Me {
  email: string;
  name: string;
  agents: string[];
}

/** Whether `a` is the viewer or one of the viewer's own agents. */
export const isMine = (a: DocketActor | null, me: Pick<Me, 'email' | 'agents'>) =>
  !!a && (a.kind === 'person' ? a.email === me.email : me.agents.includes(a.agent));

/** Whether a card is assigned to the viewer or their agents: Docket's `mine` (a Linear assignee who is the viewer
 * too), or its assignee as just changed here. */
export const isMineCard = (c: Pick<DocketCard, 'assignee' | 'mine'>, me: Pick<Me, 'email' | 'agents'>) =>
  c.assignee ? isMine(c.assignee, me) : c.mine;

/** The Linear re-sync while it runs, as a line ("Re-syncing 340 of 1,214"); '' otherwise. */
export const resyncLine = ({ repair }: Pick<DocketLinear, 'repair'>) =>
  repair.state === 'running' ? `Re-syncing ${thousands(repair.done)} of ${thousands(repair.total)}` : '';

/** The viewer's own agent an issue on this board can go to ('' : none of theirs is on it). */
export const myAgent = (d: Pick<DocketBoard, 'assignable' | 'me'>) =>
  d.me.agents.find((a) =>
    d.assignable.some((x) => x.assignee.kind === 'agent' && x.assignee.agent === a && !x.assignee.companion),
  ) ?? '';

/** Who an issue is for, as the board names them: the viewer is "You", their agent "Your agent". */
export function assigneeName(a: DocketActor | null, name: string, me: Pick<Me, 'email' | 'agents'>): string {
  if (!a) return '';
  if (a.kind === 'person') return a.email === me.email ? 'You' : name || a.email;
  return name || a.agent;
}

// --- filters ---------------------------------------------------------------------------------------------------------

export interface Filters {
  status: string;
  priority: Priority | null;
  label: string;
  assignee: string; // an actor key, 'mine' (the viewer or their agents), 'none' for no one
  agent: '' | 'yes' | 'no'; // assigned to an agent, or not
  waits: DocketWaits;
  q: string;
}

export const NO_FILTERS: Filters = { status: '', priority: null, label: '', assignee: '', agent: '', waits: '', q: '' };
/** My issues: the ones assigned to the viewer or their agents. */
export const MINE: Filters = { ...NO_FILTERS, assignee: 'mine' };

/** How many filters are on (the search not counted: it shows in its own field). */
export const filtersOn = (f: Filters) =>
  [f.status, f.priority !== null, f.label, f.assignee, f.agent, f.waits].filter(Boolean).length;

/** Whether card `c` passes the filters; `found` holds the issues Docket found the search's words in (description,
 * comments). */
export function matches(
  c: DocketCard,
  f: Filters,
  me: Pick<Me, 'email' | 'agents'>,
  found: ReadonlySet<string> = new Set(),
): boolean {
  if (f.status && c.status !== f.status) return false;
  if (f.priority !== null && c.priority !== f.priority) return false;
  if (f.label && !c.labels.some((l) => l.toLowerCase() === f.label.toLowerCase())) return false;
  if (f.assignee === 'none' && c.assignee !== null) return false;
  if (f.assignee === 'mine' && !isMineCard(c, me)) return false;
  if (f.assignee && f.assignee !== 'none' && f.assignee !== 'mine' && actorKey(c.assignee) !== f.assignee) return false;
  if (f.agent && (c.assignee?.kind === 'agent') !== (f.agent === 'yes')) return false;
  if (f.waits && c.waitsOn !== f.waits) return false;
  const q = f.q.trim().toLowerCase();
  if (!q) return true;
  return found.has(c.id) || [c.title, c.identifier, c.linear.key, ...c.labels].some((s) => s.toLowerCase().includes(q));
}

/** The board header's counts: the open and started issues among `shown` (what the groups list), and all the board's
 * open ones. Open issues are never paged, so the older closed ones loaded or not change nothing here. */
export function headerCounts(all: DocketCard[], shown: DocketCard[], statuses: Pick<DocketStatus, 'id' | 'type'>[]) {
  const type = new Map(statuses.map((s) => [s.id, s.type]));
  const open = shown.filter((c) => !c.closed);
  return {
    open: open.length,
    total: all.filter((c) => !c.closed).length,
    started: open.filter((c) => type.get(c.status) === 'started').length,
  };
}

/** "124 open · 63 in progress", or with a narrowed board "3 of 124 open · 1 in progress". */
export const headerLine = (c: ReturnType<typeof headerCounts>) =>
  `${c.open === c.total ? c.open : `${c.open} of ${c.total}`} open · ${c.started} in progress`;

export const byPosition = (a: DocketCard, b: DocketCard) => a.position - b.position;

/** A status's cards in their order. */
export const columnCards = (cards: DocketCard[], status: string) =>
  cards.filter((c) => c.status === status).toSorted(byPosition);

export type GroupBy = 'status' | 'priority' | 'assignee' | 'label';
export type SortBy = 'manual' | 'priority' | 'updated' | 'created' | 'due';

export interface Group {
  key: string;
  label: string;
  cards: DocketCard[];
  status?: DocketStatus; // the status it lists, grouped by status
}

const sorter = (sort: SortBy, statuses: DocketStatus[]) => {
  const at = new Map(statuses.map((s, i) => [s.id, i]));
  const manual = (a: DocketCard, b: DocketCard) =>
    (at.get(a.status) ?? 99) - (at.get(b.status) ?? 99) || byPosition(a, b);
  const sorts: Record<SortBy, (a: DocketCard, b: DocketCard) => number> = {
    manual,
    priority: (a, b) => priorityRank(a.priority) - priorityRank(b.priority) || manual(a, b),
    updated: (a, b) => b.updated - a.updated,
    created: (a, b) => b.created - a.created,
    // no due date last
    due: (a, b) => (a.due || '9999').localeCompare(b.due || '9999') || manual(a, b),
  };
  return sorts[sort];
};

/** The list's groups in their order, each sorted. By status every open status shows (each says what it holds) and a
 * closed one only when it has issues; the other groupings leave empty groups out. An issue with two labels is under
 * both. */
export function groupCards(
  cards: DocketCard[],
  by: GroupBy,
  sort: SortBy,
  statuses: DocketStatus[],
  me: Pick<Me, 'email' | 'agents'>,
): Group[] {
  const ordered = orderStatuses(statuses);
  const sorted = [...cards].toSorted(sorter(sort, ordered));
  if (by === 'status')
    return ordered
      .map((s) => ({ key: s.id, label: s.name, status: s, cards: sorted.filter((c) => c.status === s.id) }))
      .filter((g) => g.cards.length || !isClosedType(g.status.type));
  if (by === 'priority')
    return [1, 2, 3, 4, 0]
      .map((p) => ({
        key: String(p),
        label: PRIORITY_LABEL[p as Priority],
        cards: sorted.filter((c) => c.priority === p),
      }))
      .filter((g) => g.cards.length);
  const groups = new Map<string, Group>();
  const put = (key: string, label: string, c: DocketCard) => {
    const g = groups.get(key) ?? { key, label, cards: [] };
    g.cards.push(c);
    groups.set(key, g);
  };
  for (const c of sorted) {
    if (by === 'assignee')
      put(actorKey(c.assignee), c.assignee ? assigneeName(c.assignee, c.assigneeName, me) : 'No assignee', c);
    else if (c.labels.length) for (const l of c.labels) put(l.toLowerCase(), l, c);
    else put('', 'No label', c);
  }
  // the viewer and theirs first, no one last; then A to Z
  const weight = (g: Group) => {
    if (g.key === '') return 2;
    const first = g.cards[0];
    return by === 'assignee' && first && isMine(first.assignee, me) ? 0 : 1;
  };
  return [...groups.values()].toSorted((a, b) => weight(a) - weight(b) || a.label.localeCompare(b.label));
}

/** Where a card sits: its status and the card after it (null: last), so a move can be put back. */
export function placeOf(cards: DocketCard[], id: string): { status: string; before: string | null } | null {
  const card = cards.find((c) => c.id === id);
  if (!card) return null;
  const order = columnCards(cards, card.status).map((c) => c.id);
  return { status: card.status, before: order[order.indexOf(id) + 1] ?? null };
}

/** Which card a drag moved from `old` to `next` (the same cards): the one whose removal leaves both orders alike. */
export function movedIn(old: string[], next: string[]): string | null {
  const without = (order: string[], id: string) => order.filter((x) => x !== id).join('\n');
  return next.find((id, i) => old[i] !== id && without(old, id) === without(next, id)) ?? null;
}

/** The card after `id` in a new order (null: it is last): what a move sends as `before`. */
export const beforeIn = (order: string[], id: string) => order[order.indexOf(id) + 1] ?? null;

/** The board as it looks once `id` moved to `status` before `before` (null: the end), as Docket will place it:
 * halfway between its new neighbours. `now` in milliseconds. */
export function moveCard(
  cards: DocketCard[],
  id: string,
  status: string,
  before: string | null,
  now: number,
): DocketCard[] {
  const peers = columnCards(cards, status).filter((c) => c.id !== id);
  const at = before === null ? -1 : peers.findIndex((c) => c.id === before);
  let position: number;
  if (at < 0) position = (peers.at(-1)?.position ?? 0) + 1;
  else {
    const hi = peers[at]?.position ?? 0;
    const lo = at > 0 ? (peers[at - 1]?.position ?? hi - 2) : hi - 2;
    position = (lo + hi) / 2;
  }
  return cards.map((c) =>
    c.id === id ? { ...c, status, position, entered: c.status === status ? c.entered : now, updated: now } : c,
  );
}

/** The next card's id `step` places from `current` in `ids` (the first when none is focused), held at the ends. */
export function stepFocus(ids: string[], current: string | null, step: number): string | null {
  if (!ids.length) return null;
  const at = current === null ? -1 : ids.indexOf(current);
  if (at < 0) return ids[0] ?? null;
  return ids[Math.min(ids.length - 1, Math.max(0, at + step))] ?? null;
}

// --- selection and bulk edits ---------------------------------------------------------------------------------------

/** What a key like S or P changes: the selected cards, else the one under the cursor. */
export const targetsOf = (selected: string[], cursor: string | null) =>
  selected.length ? selected : cursor ? [cursor] : [];

/** One change to many cards, as `bulk` takes it. */
export interface BulkValues {
  status?: string;
  priority?: Priority;
  assignee?: DocketActor | null;
  addLabels?: string[];
  removeLabels?: string[];
  estimate?: number | null;
  due?: string;
  project?: string;
  archive?: true;
}

/** The cards whose runs `values` would stop at once: it takes the viewer's own agent off an issue it works on. */
export function stopsRuns(cards: DocketCard[], values: BulkValues, me: Pick<Me, 'agents'>): DocketCard[] {
  if (!('assignee' in values)) return [];
  const to = actorKey(values.assignee ?? null);
  return cards.filter(
    (c) =>
      isRunning(c) &&
      c.assignee?.kind === 'agent' &&
      me.agents.includes(c.assignee.agent) &&
      actorKey(c.assignee) !== to,
  );
}

/** The board as it looks once `values` changed the cards `ids`: shown before Docket answers. A status change puts
 * each card at the end of its new status. `now` in milliseconds. */
export function bulkShown(cards: DocketCard[], ids: string[], v: BulkValues, now: number): DocketCard[] {
  let out = v.archive ? cards.filter((c) => !ids.includes(c.id)) : cards;
  if (v.status !== undefined) {
    const to = v.status;
    for (const id of ids) if (out.find((c) => c.id === id)?.status !== to) out = moveCard(out, id, to, null, now);
  }
  const gone = new Set((v.removeLabels ?? []).map((l) => l.toLowerCase()));
  return out.map((c) => {
    if (!ids.includes(c.id)) return c;
    const next = { ...c, updated: now };
    if (v.priority !== undefined) next.priority = v.priority;
    if (v.assignee !== undefined) next.assignee = v.assignee;
    if (v.estimate !== undefined) next.estimate = v.estimate;
    if (v.due !== undefined) next.due = v.due;
    if (v.project !== undefined) next.project = v.project;
    if (v.addLabels || v.removeLabels) {
      const kept = c.labels.filter((l) => !gone.has(l.toLowerCase()));
      const added = (v.addLabels ?? []).filter((l) => !kept.some((k) => k.toLowerCase() === l.toLowerCase()));
      next.labels = [...kept, ...added];
    }
    return next;
  });
}

/** The labels every one of `cards` has (what a bulk label picker shows as ticked). */
export function sharedLabels(cards: DocketCard[]): string[] {
  const [first, ...rest] = cards;
  if (!first) return [];
  return first.labels.filter((l) => rest.every((c) => c.labels.some((x) => x.toLowerCase() === l.toLowerCase())));
}

/** What a label pick changed over the shared labels: the names to add and to take off. */
export function labelChange(shared: string[], next: string[]): Pick<BulkValues, 'addLabels' | 'removeLabels'> {
  const low = (list: string[]) => new Set(list.map((l) => l.toLowerCase()));
  const had = low(shared);
  const now = low(next);
  return {
    addLabels: next.filter((l) => !had.has(l.toLowerCase())),
    removeLabels: shared.filter((l) => !now.has(l.toLowerCase())),
  };
}

// --- views ----------------------------------------------------------------------------------------------------------

/** The built-in views before the saved ones: everything, and Linear's My issues. */
export const ALL_ISSUES = 'all';
export const MY_ISSUES = 'mine';

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** A saved view's filters as the page uses them; what it does not set stays off. */
export function viewFilters(saved: Record<string, unknown> | undefined): Filters {
  const f = saved ?? {};
  const labels = Array.isArray(f.labels) ? f.labels.filter((x): x is string => typeof x === 'string') : [];
  const priority = PRIORITIES.find((p) => p === f.priority) ?? null;
  const agent = f.agent === 'yes' || f.agent === 'no' ? f.agent : '';
  const waits = f.waits === 'you' || f.waits === 'someone' || f.waits === 'stuck' ? f.waits : '';
  return {
    ...NO_FILTERS,
    status: str(f.status),
    priority,
    label: str(f.label) || (labels[0] ?? ''),
    assignee: str(f.assignee),
    agent,
    waits,
    q: str(f.q),
  };
}

/** The filters as a view keeps them: only those that are on. */
export function savedFilters(f: Filters): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(f)) if (v !== null && v !== '') out[k] = typeof v === 'string' ? v.trim() : v;
  return out;
}

export const sameFilters = (a: Filters, b: Filters) =>
  JSON.stringify(savedFilters(a)) === JSON.stringify(savedFilters(b));

// --- @mentions ------------------------------------------------------------------------------------------------------

export interface Mentionable {
  id: string;
  handle: string;
  name: string;
  kind: 'person' | 'companion' | 'agent';
  agent?: string; // a companion's agent
}

/** Who an @ can name: the board's people, then the viewer's own companions and agents (a teammate's companion is
 * never yours to ask). */
export function mentionables(d: Pick<DocketBoard, 'members' | 'companions' | 'me'>): Mentionable[] {
  return [
    ...d.members.map((p) => ({
      id: p.email,
      handle: p.handle,
      name: p.email === d.me.email ? `${p.name} (you)` : p.name,
      kind: 'person' as const,
    })),
    ...d.companions.map((c) => ({
      id: `${c.agent}/${c.handle}`,
      handle: c.handle,
      name: c.name,
      kind: 'companion' as const,
      agent: c.agent,
    })),
    ...d.me.agents.map((a) => ({ id: a, handle: a, name: `${a} (your agent)`, kind: 'agent' as const })),
  ].filter((m) => m.handle);
}

/** The @word the caret is in: where its @ is and what follows it, or null when the caret is not in one. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|[\s([{])@([\w.-]{0,40})$/.exec(before);
  if (!m) return null;
  const query = m[2] ?? '';
  return { start: caret - query.length - 1, query };
}

/** Who an @query names, best first: a handle that starts with it, then a name with a word that does. */
export function matchMentions(list: Mentionable[], query: string, max = 8): Mentionable[] {
  const q = query.toLowerCase();
  const handle = list.filter((m) => m.handle.toLowerCase().startsWith(q));
  const named = list.filter(
    (m) =>
      !handle.includes(m) &&
      m.name
        .toLowerCase()
        .split(/[\s()]+/)
        .filter(Boolean)
        .some((w) => w.startsWith(q)),
  );
  return [...handle, ...named].slice(0, max);
}

/** The text once `@handle ` replaces the @query from `start` to `caret`, and where the caret goes. */
export function insertMention(
  text: string,
  start: number,
  caret: number,
  handle: string,
): { text: string; caret: number } {
  const rest = text.slice(caret);
  const word = `@${handle}${rest.startsWith(' ') ? '' : ' '}`;
  return { text: text.slice(0, start) + word + rest, caret: start + word.length + (rest.startsWith(' ') ? 1 : 0) };
}

// --- relations, due dates -------------------------------------------------------------------------------------------

export const RELATION_LABEL: Record<DocketRelation['type'], string> = {
  blocks: 'Blocks',
  blocked_by: 'Blocked by',
  related: 'Related to',
  duplicate: 'Duplicate of',
  duplicated_by: 'Duplicated by',
};
/** The kinds one adds (Duplicated by is the other issue's Duplicate of). */
export const RELATION_KINDS = ['blocks', 'blocked_by', 'related', 'duplicate'] as const;

/** A day as YYYY-MM-DD in the reader's own time zone. */
export function ymd(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function addDays(day: string, n: number): string {
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  return ymd(new Date(y, m - 1, d + n));
}

/** A due date's state: overdue once its day has passed, soon from two days before it. */
export function dueState(due: string, today: string): '' | 'overdue' | 'soon' {
  if (!due) return '';
  if (due < today) return 'overdue';
  return due <= addDays(today, 2) ? 'soon' : '';
}

/** Monday next week, Linear's "Next week". */
export function nextWeek(today: string): string {
  const [y = 0, m = 1, d = 1] = today.split('-').map(Number);
  const day = new Date(y, m - 1, d).getDay();
  return addDays(today, (8 - day) % 7 || 7);
}

// --- the history ----------------------------------------------------------------------------------------------------

const FIELD: Record<string, string> = {
  title: 'the title',
  body: 'the description',
  priority: 'the priority',
  labels: 'the labels',
  assignee: 'the assignee',
  estimate: 'the estimate',
  due: 'the due date',
  parent: 'the parent',
  project: 'the project',
};

// a relation as the history says it was made (it is kept on the side that blocks or duplicates)
const RELATED: Record<string, string> = {
  blocks: 'as blocking',
  blocked_by: 'as blocked by',
  related: 'as related to',
  duplicate: 'as a duplicate of',
};

const ASKED: Record<string, string> = {
  plan: 'its plan',
  merge: 'to merge',
  start: 'to start',
  stop: 'to stop',
  question: 'a question',
  stalled: 'to nudge or stop',
};

/** Who did it, as the history names them: the viewer is "You", the pipeline the agent. */
export function byName(by: string, me: string): string {
  if (by === me) return 'You';
  if (by === 'pipeline') return 'The agent';
  return capitalize(by);
}

/** One line of the history ("You moved it from Ready to Working"), or null for what the timeline shows otherwise (a
 * comment) or not at all (a reorder). `issue` names an issue by its id or identifier; `me` is the viewer's name. */
export function historyLine(
  e: DocketLogEntry,
  issue: (ref: string) => string,
  me: string,
): { icon: string; text: string } | null {
  const who = byName(e.by, me);
  switch (e.kind) {
    case 'created':
      return { icon: 'plus', text: `${who} created it${e.to ? ` in ${e.to}` : ''}` };
    case 'moved':
      return {
        icon: 'next',
        text: e.from ? `${who} moved it from ${e.from} to ${e.to}` : `${who} moved it to ${e.to}`,
      };
    case 'edited': {
      const field = FIELD[e.detail] ?? e.detail;
      if (e.detail === 'body' || e.detail === 'title') return { icon: 'edit', text: `${who} changed ${field}` };
      if (e.detail === 'priority') {
        const n = Number(e.to);
        const p = PRIORITIES.includes(n as Priority) ? PRIORITY_LABEL[n as Priority] : e.to;
        return { icon: 'sort', text: `${who} set the priority to ${p}` };
      }
      if (e.detail === 'parent')
        return { icon: 'layers', text: e.to ? `${who} put it under ${e.to}` : `${who} took it out of its parent` };
      if (e.detail === 'assignee')
        return {
          icon: 'user',
          text: e.to ? `${who} assigned it to ${e.to}` : `${who} took it off ${e.from || 'its assignee'}`,
        };
      return { icon: 'edit', text: e.to ? `${who} set ${field} to ${e.to}` : `${who} cleared ${field}` };
    }
    case 'archived':
      return { icon: 'trash', text: `${who} archived it` };
    case 'stage': {
      // a past stop reads as the ask it was, not the run's "Stopping…" of now
      const stage = e.to === 'stopping' ? 'Stop asked' : stageLabel(e.to as DocketStage) || 'Idle';
      return { icon: 'history', text: `${stage}${e.detail ? `: ${e.detail}` : ''}` };
    }
    case 'asked': {
      const [kind = '', ...rest] = e.detail.split(': ');
      return {
        icon: 'alert',
        text: `${who} asked ${ASKED[kind] ?? 'something'}${rest.length ? `: ${rest.join(': ')}` : ''}`,
      };
    }
    case 'decided':
      return { icon: 'check', text: `${who} decided ${e.detail}` };
    case 'related':
      return { icon: 'layers', text: `${who} marked it ${RELATED[e.from] ?? `${e.from} to`} ${issue(e.to)}` };
    case 'unrelated':
      return { icon: 'layers', text: `${who} removed a relation to ${issue(e.to)}` };
    case 'asked_companion':
      return { icon: 'chat', text: `${who} asked ${e.detail || 'a companion'}` };
    case 'steered':
      return { icon: 'chat', text: `${who} told the run: ${e.detail}` };
    case 'shared':
      return { icon: 'send', text: `${who} shared a comment to Linear` };
    case 'synced':
      return { icon: 'refresh', text: `Linear: ${e.detail || e.to}` };
    case 'conflict':
      return { icon: 'alert', text: `Conflict with Linear: ${e.detail}` };
    case 'unreached':
      return { icon: 'alert', text: e.detail };
    case 'unstopped': // before halts were kept as states
      return { icon: 'alert', text: `Its T3 chat didn’t stop: ${haltWhy(e.detail)} — stop it in T3 yourself.` };
    case 'halt': // detail: what the agent saw in T3
      if (e.to === 'confirming') return { icon: 'history', text: 'Sent T3 the stop for its chat' };
      if (e.to === 'requesting') return { icon: 'alert', text: `${haltWhy(e.detail)} — sending another stop` };
      if (e.to === 'halted') return { icon: 'check', text: `Its T3 chat stopped: ${e.detail}` };
      return { icon: 'alert', text: `Its T3 chat didn’t stop: ${haltWhy(e.detail)} — stop it in T3 yourself.` };
    case 'commented':
    case 'comment_deleted':
    case 'reordered':
      return null;
    default:
      return { icon: 'history', text: e.detail || e.kind };
  }
}

const TSHIRT: Record<number, string> = { 1: 'XS', 2: 'S', 3: 'M', 5: 'L', 8: 'XL' };
/** An estimate as the board's scale says it: "3 points", or a T-shirt size. */
export const estimateLabel = (d: Pick<DocketBoard, 'board'>, n: number) =>
  d.board.estimates === 'tshirt' ? (TSHIRT[n] ?? String(n)) : plural(n, 'point');

/** The key a name suggests: its words' first letters, else its first letters, in capitals. */
export function keyFor(name: string): string {
  const words = name
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, '')
    .split(/\s+/)
    .filter(Boolean);
  const key = words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] ?? '').slice(0, 3);
  return key.replace(/^[^A-Z]+/, '').slice(0, 10);
}

/** The board plain /docket opens: the last one opened, else the person's own private one, else the first they can
 * edit, else the first. */
export function homeBoard(boards: readonly DocketBoardSummary[], last: string): DocketBoardSummary | undefined {
  return (
    boards.find((b) => b.key === last) ??
    boards.find((b) => b.kind === 'private') ??
    boards.find((b) => b.role !== 'viewer') ??
    boards[0]
  );
}
