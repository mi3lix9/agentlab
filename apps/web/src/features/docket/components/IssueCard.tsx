import * as stylex from '@stylexjs/stylex';
import { Checkbox, Icon } from 'liquid-glass-ui-sdk';
import { colors, duration, font, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ReactNode } from 'react';
import type { Board as DocketBoard, IssueCard as DocketCard, Status as DocketStatus } from '@agentlab/core/docket';
import {
  ageIn,
  assigneeName,
  dueState,
  estimateLabel,
  isHalting,
  isRunning,
  PRIORITY_LABEL,
  queuedSince,
  runLabel,
  stuckQueued,
  waitLine,
  stageTone,
  WAITS_LABEL,
  ymd,
} from '@/features/docket/utils/docket';
import { DEFAULT_DISPLAY, type CardProp, type Display } from '@/features/docket/utils/docketPrefs';
import { ago, dayMonth } from '@/shared/utils/format';
import { couldNot } from '@/shared/utils/jobs';
import { useNowFor, AgentMark, PersonMark, LiveLine } from '@agentlab/ui';
import { LabelPill, PriorityIcon, StatusMark, TaskRing } from './IssueMarks';
import type { RowAction } from '@agentlab/ui';

// An issue drawn small: a card on a board column, a dense row in a list, and the lines both use (whom it waits on,
// where its run stands, its PR, a call that failed, its due date).

const styles = stylex.create({
  card: {
    position: 'relative',
    display: 'grid',
    gap: { default: space.sm, [media.desktop]: space.md },
    paddingBlock: { default: space.md, [media.desktop]: space.lg },
    paddingInline: { default: space.lg, [media.desktop]: space.xl },
    borderRadius: radius.md,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: { default: colors.line, ':hover': colors.line2 },
    backgroundColor: colors.panel,
    minWidth: 0,
    overflow: 'hidden',
    transitionProperty: 'border-color',
    transitionDuration: duration.quick,
  },
  // a long column lays out and paints only the cards near the view
  offView: { contentVisibility: 'auto', containIntrinsicSize: 'auto 88px' },
  // the status mark, or the agent's ring, before the title
  titleRow: { display: 'flex', alignItems: 'flex-start', gap: space.sm, minWidth: 0 },
  titleMark: { display: 'inline-flex', flexShrink: 0, paddingBlockStart: 2 },
  created: { fontSize: type.footnote, color: colors.faint },
  // a card's property, as Linear's: a quiet outlined chip
  chip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xxs,
    height: 20,
    paddingInline: space.xs,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  },
  // the offer to hand an unassigned card to the agent waits for a hover or focus (a finger always sees it)
  offer: {
    opacity: {
      default: 0,
      ':focus-within': 1,
      [stylex.when.ancestor(':hover')]: 1,
      [stylex.when.ancestor(':focus-within')]: 1,
      [media.coarse]: 1,
    },
    transitionProperty: 'opacity',
    transitionDuration: duration.quick,
  },
  // what needs you is framed in amber, whole; never a stripe or a fill
  cardYou: { borderColor: { default: colors.warn, ':hover': colors.warn } },
  cardStuck: { borderColor: { default: colors.bad, ':hover': colors.bad } },
  cardPicked: { borderColor: { default: colors.accent, ':hover': colors.accent } },
  top: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    minWidth: 0,
    minHeight: 22,
    fontSize: type.footnote,
    color: colors.faint,
  },
  key: {
    fontFamily: font.mono,
    fontSize: type.footnote,
    color: colors.faint,
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  },
  grow: { flexGrow: 1, minWidth: 0 },
  // the title opens the card; its ::after stretches over the whole card so a tap anywhere opens it
  open: {
    appearance: 'none',
    padding: 0,
    margin: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.fg,
    fontFamily: font.sans,
    // a desktop's card reads a step larger than its dense body text
    fontSize: { default: type.body, [media.desktop]: '15px' },
    fontWeight: 500,
    lineHeight: 1.35,
    textAlign: 'start',
    cursor: 'pointer',
    minWidth: 0,
    overflowWrap: 'anywhere',
    '::after': { content: '""', position: 'absolute', inset: 0, borderRadius: radius.md },
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineColor: colors.focus,
    outlineOffset: 2,
  },
  spoken: {
    position: 'absolute',
    width: 1,
    height: 1,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  },
  // its marks: priority, labels, sub-issues, comments and the due date, wrapping rather than cut off
  marks: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space.sm,
    rowGap: space.xxs,
    minWidth: 0,
    fontSize: type.footnote,
    color: colors.faint,
  },
  meta: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xxs,
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  },
  due: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xxs,
    height: 22,
    paddingInline: space.sm,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    whiteSpace: 'nowrap',
  },
  dueOverdue: { color: colors.bad, borderColor: colors.bad },
  dueSoon: { color: colors.warn, borderColor: colors.warn },
  // what it waits on, its run and its PR wrap onto more lines rather than cut off
  foot: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space.sm,
    rowGap: space.xxs,
    minWidth: 0,
    fontSize: type.footnote,
    color: colors.muted,
  },
  // controls on a card sit over the stretched title
  above: {
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    flexShrink: 0,
  },
  // the grip's whole target reaches into the card's padding: its icon lines up with the title, the row keeps its height
  handle: { marginInlineStart: `calc(-1 * ${space.lg})`, marginBlock: `calc(-1 * ${space.md})` },
  status: { display: 'inline-flex', alignItems: 'center', gap: space.xxs, minWidth: 0, whiteSpace: 'nowrap' },
  statusText: { whiteSpace: 'normal' },
  statusIcon: { flexShrink: 0 },
  statusWraps: { flexWrap: 'wrap' },
  // a line that may wrap keeps its icon by the first line
  statusFirstLine: { alignItems: 'baseline' },
  // a phrase that wraps whole: "queued 6 min ago", never "ago" alone
  keepTogether: { whiteSpace: 'nowrap' },
  you: { color: colors.warn, fontWeight: 600 },
  stuck: { color: colors.bad, fontWeight: 600 },
  someone: { color: colors.muted },
  info: { color: colors.info },
  ok: { color: colors.ok },
  bad: { color: colors.bad },
  warn: { color: colors.warn },
  idle: { color: colors.muted },
  // a status mark that is also the status picker
  face: {
    appearance: 'none',
    display: 'inline-grid',
    placeItems: 'center',
    padding: 0,
    margin: `calc(-1 * ${space.xs})`,
    minWidth: { default: 24, [media.coarse]: 32 },
    minHeight: { default: 24, [media.coarse]: 32 },
    borderWidth: 0,
    borderRadius: radius.pill,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    color: 'inherit',
    cursor: 'pointer',
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineColor: colors.focus,
  },
  // the agent's mark: its badge and name when the card is the agent's, a faint offer to assign when not
  agent: {
    appearance: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    flexShrink: 0,
    minHeight: { default: 24, [media.coarse]: 32 },
    minWidth: { default: 24, [media.coarse]: 32 },
    justifyContent: 'center',
    paddingInline: space.xs,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderStyle: 'solid',
    fontFamily: font.sans,
    fontSize: type.footnote,
    fontWeight: 500,
    cursor: 'pointer',
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineColor: colors.focus,
    outlineOffset: 1,
  },
  agentOn: { borderColor: colors.line2, backgroundColor: colors.raised, color: colors.fg, paddingInlineEnd: space.sm },
  // a card's corner: the agent's badge alone
  agentFace: { paddingInline: 0, paddingInlineEnd: 0, borderColor: 'transparent', backgroundColor: 'transparent' },
  agentOff: {
    borderColor: { default: 'transparent', ':hover': colors.line },
    backgroundColor: 'transparent',
    color: { default: colors.faint, ':hover': colors.fg },
  },
  // a list row, one line as Linear's: on a phone the status, identifier, title, then priority and who has it
  row: {
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: {
      default: '22px 16px 64px 16px minmax(0, 1fr) auto auto',
      [media.phone]: '16px auto minmax(0, 1fr) auto',
    },
    gridTemplateAreas: {
      default: '"pick prio key status title marks meta"',
      [media.phone]: '"status key title meta"',
    },
    alignItems: 'center',
    columnGap: { default: space.lg, [media.phone]: space.md },
    rowGap: space.xxs,
    paddingBlock: { default: space.sm, [media.phone]: space.xs },
    paddingInline: { default: space.xl, [media.phone]: space.xl },
    minHeight: { default: 40, [media.coarse]: 48 },
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    minWidth: 0,
  },
  // once picking has begun a phone's rows show their boxes too (a null default would drop the desktop's template)
  rowPicking: {
    gridTemplateColumns: {
      default: '22px 16px 64px 16px minmax(0, 1fr) auto auto',
      [media.phone]: '22px 16px auto minmax(0, 1fr) auto',
    },
    gridTemplateAreas: {
      default: '"pick prio key status title marks meta"',
      [media.phone]: '"pick status key title meta"',
    },
  },
  rowPrio: { gridArea: 'prio', display: { default: 'flex', [media.phone]: 'none' }, alignItems: 'center' },
  rowStatus: { gridArea: 'status', display: 'flex', alignItems: 'center', justifyContent: 'center' },
  rowKey: { gridArea: 'key', display: 'block', minWidth: { default: null, [media.phone]: 44 } },
  // WebKit clamps no button: the title inside it clamps itself
  clamp: { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
  clampOne: { WebkitLineClamp: 1 },
  rowTitle: { gridArea: 'title', fontSize: type.body },
  rowMarks: {
    gridArea: 'marks',
    display: { default: 'flex', [media.phone]: 'none' },
    alignItems: 'center',
    gap: space.xxs,
    minWidth: 0,
    maxWidth: 260,
    overflow: 'hidden',
  },
  rowMeta: {
    gridArea: 'meta',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexWrap: { default: 'wrap', [media.phone]: 'nowrap' },
    gap: space.sm,
    fontSize: type.footnote,
    color: colors.faint,
  },
  rowPhoneOnly: { display: { default: 'none', [media.phone]: 'inline-flex' }, alignItems: 'center' },
  rowDeskOnly: { display: { default: 'contents', [media.phone]: 'none' } },
  rowPick: { gridArea: 'pick', display: { default: 'flex', [media.phone]: 'none' }, alignItems: 'center' },
  rowPickShown: { display: 'flex' },
  // above the stretched title, so a press on the box selects rather than opens
  pick: {
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    opacity: {
      default: 0,
      ':focus-within': 1,
      [stylex.when.ancestor(':hover')]: 1,
      [stylex.when.ancestor(':focus-within')]: 1,
    },
    transitionProperty: 'opacity',
    transitionDuration: duration.quick,
  },
  pickShown: { opacity: 1 },
});

/** Text for a screen reader alone, where a mark says it to the eye. */
export const SpokenOnly = ({ children }: { children: string }) => (
  <span {...stylex.props(styles.spoken)}>{children}</span>
);

/** Who the card waits on, as an icon and a word (never colour alone); nothing when it waits on no one. */
export function Waits({ card }: { card: Pick<DocketCard, 'waitsOn' | 'stage'> }) {
  const w = card.waitsOn;
  // a queued run that hasn't started says so in its run line
  if (!w || stuckQueued(card)) return null;
  const icon = w === 'you' ? 'alert' : w === 'stuck' ? 'close' : 'clock';
  return (
    <span {...stylex.props(styles.status, styles[w])}>
      <Icon name={icon} size={13} />
      <span {...stylex.props(styles.statusText)}>{WAITS_LABEL[w]}</span>
    </span>
  );
}

/** Where its run stands: "Planning · 2 min", "Stopping…", "Still running in T3 — couldn't stop it", or nothing before
 * a run. */
export function RunLine({ card }: { card: DocketCard }) {
  // a queued run that waits on something says what, in place of how long it has been queued
  // (so does a running run whose chat a usage limit holds)
  const held = card.stage === 'queued' ? card.waitsOn !== 'stuck' : isRunning(card);
  const waits = (now: number) => (held ? waitLine(card, now) : '');
  const since = (now: number) => (isRunning(card) ? ago(card.ran ?? card.updated, now) : '');
  const now = useNowFor((n) => waits(n) || since(n));
  if (!card.stage) return null;
  const tone = stageTone(card);
  const unstopped = card.halt?.state === 'stuck';
  if (stuckQueued(card))
    return (
      <span {...stylex.props(styles.status, styles.bad, styles.statusFirstLine)}>
        <Icon name="close" size={13} />
        <span {...stylex.props(styles.statusText)}>
          <b {...stylex.props(styles.stuck)}>Hasn’t started</b> ·{' '}
          <span {...stylex.props(styles.keepTogether)}>{queuedSince(card, now)}</span>
        </span>
      </span>
    );
  const waiting = waits(now);
  if (waiting)
    return (
      <span {...stylex.props(styles.status, styles.idle, styles.statusFirstLine)}>
        <Icon name="clock" size={13} />
        <span {...stylex.props(styles.statusText)}>{waiting}</span>
      </span>
    );
  return (
    <span {...stylex.props(styles.status, styles[tone])}>
      {isRunning(card) && card.waitsOn !== 'you' ? <Icon name="bot" size={13} /> : null}
      {isHalting(card) ? <Icon name="clock" size={13} /> : null}
      {unstopped ? <Icon name="close" size={13} /> : null}
      <span {...stylex.props(styles.statusText)}>
        {runLabel(card)}
        {isRunning(card) ? ` · ${since(now)}` : ''}
      </span>
    </span>
  );
}

const today = (now: number) => ymd(new Date(now));

/** How long it has been in its status: "3 d". */
function AgeIn({ card }: { card: DocketCard }) {
  const now = useNowFor((n) => ageIn(card, n));
  return <span title="In this status">{ageIn(card, now)}</span>;
}

/** The pull request's number, its repository in the hint. */
function PrLine({ card }: { card: Pick<DocketCard, 'pr'> }) {
  if (!card.pr) return null;
  return (
    <span {...stylex.props(styles.status, styles.idle, styles.statusWraps)} title={card.pr.repo}>
      <Icon name="branch" size={13} />
      <span>#{card.pr.number}</span>
    </span>
  );
}

/** A call about the issue that waits on another try, or ran out of them, with its reason. */
function JobLine({ d, card }: { d: Pick<DocketBoard, 'jobs'>; card: Pick<DocketCard, 'id'> }) {
  const job = d.jobs.find((j) => j.issue === card.id)?.job;
  if (!job) return null;
  const failed = job.state === 'failed';
  return (
    <span {...stylex.props(styles.status, failed ? styles.bad : styles.warn)} title={job.failedReason ?? undefined}>
      <Icon name={failed ? 'alert' : 'restart'} size={13} {...stylex.props(styles.statusIcon)} />
      <span {...stylex.props(styles.statusText)}>
        {failed ? couldNot(job) : `Retrying ${job.title.toLowerCase()} · try ${job.attempt + 1} of ${job.attempts}`}
        {failed && job.failedReason ? `: ${job.failedReason}` : ''}
      </span>
    </span>
  );
}

/** The agent's mark, which is also its switch: its badge and name (the companion's when it works as one) when the
 * card is assigned to an agent, a faint offer to give it to the viewer's agent when not. */
function AgentToggle({ card, onToggle, face }: { card: DocketCard; onToggle?: () => unknown; face?: boolean }) {
  const a = card.assignee;
  const on = a?.kind === 'agent';
  const name = on ? card.assigneeName || a.agent : '';
  if (!on && !onToggle) return null;
  if (!onToggle)
    return (
      <span {...stylex.props(styles.agent, styles.agentOn, face && styles.agentFace)} title={face ? name : undefined}>
        <AgentMark name={name} size="tiny" />
        {face ? <SpokenOnly>{`Assigned to ${name}`}</SpokenOnly> : name}
      </span>
    );
  return (
    <button
      type="button"
      {...stylex.props(styles.agent, on ? styles.agentOn : styles.agentOff, on && face && styles.agentFace)}
      onClick={() => {
        void onToggle();
      }}
      aria-label={on ? `Assigned to ${name}: take “${card.title}” off it` : `Assign “${card.title}” to your agent`}
    >
      {on ? <AgentMark name={name} size="tiny" /> : <Icon name="bot" size={14} />}
      {on && !face ? name : null}
    </button>
  );
}

/** Its Linear sync when not settled: "syncing" or "not synced" (`short`: the icon alone, the word for a screen
 * reader, where the card's top row has no room). */
function SyncMark({ card, short }: { card: Pick<DocketCard, 'linear'>; short?: boolean }) {
  const synced = card.linear.synced;
  if (synced === 'ok' || synced === '') return null;
  const pending = synced === 'pending';
  const word = pending ? 'syncing' : 'not synced';
  return (
    <span {...stylex.props(styles.status, pending ? styles.idle : styles.bad)} title={word}>
      <Icon name={pending ? 'restart' : 'alert'} size={12} />
      {short ? <SpokenOnly>{word}</SpokenOnly> : word}
    </span>
  );
}

/** The due date as a small chip: red once it has passed, amber when it is close. */
function DueChip({ due }: { due: string }) {
  const now = useNowFor(today);
  if (!due) return null;
  const state = dueState(due, today(now));
  return (
    <span {...stylex.props(styles.due, state === 'overdue' && styles.dueOverdue, state === 'soon' && styles.dueSoon)}>
      <Icon name="clock" size={12} />
      {dayMonth(due)}
      {state === 'overdue' && <SpokenOnly>, overdue</SpokenOnly>}
    </span>
  );
}

/** What blocks it, in a few words: "Waiting on ENG-12", "Waiting on ENG-12 +2", or Blocked. */
const waitingLine = (card: Pick<DocketCard, 'blocked' | 'waitingOn'>) => {
  const [first, ...rest] = card.waitingOn;
  if (!first) return card.blocked ? 'Blocked' : '';
  return `Waiting on ${first}${rest.length ? ` +${rest.length}` : ''}`;
};

function Subs({ card }: { card: DocketCard }) {
  const [done, all] = card.children;
  if (all === 0) return null;
  return (
    <span {...stylex.props(styles.meta)} title="Sub-issues done">
      <Icon name="library" size={12} />
      {done}/{all}
      <SpokenOnly> sub-issues done</SpokenOnly>
    </span>
  );
}

function Comments({ card }: { card: DocketCard }) {
  if (card.comments === 0) return null;
  return (
    <span {...stylex.props(styles.meta)}>
      <Icon name="chat" size={12} />
      {card.comments}
      <SpokenOnly>{card.comments === 1 ? ' comment' : ' comments'}</SpokenOnly>
    </span>
  );
}

function Blocked({ card }: { card: DocketCard }) {
  const line = waitingLine(card);
  if (!line) return null;
  return (
    <span {...stylex.props(styles.meta, styles.bad)}>
      <Icon name="alert" size={12} />
      {line}
    </span>
  );
}

export interface CardHandlers {
  onOpen: (id: string) => void;
  /** Gives it to the viewer's agent, or takes it off an agent. */
  onAssign?: (card: DocketCard) => unknown;
  onSelect?: (id: string, shift: boolean) => void;
  /** Its status mark is the status picker's button. */
  onStatus?: (card: DocketCard) => void;
}

/** Whether a card is selected, and whether its box shows without a hover (something is selected, or a phone's list). */
export interface Picking {
  selected?: boolean;
  showPick?: boolean;
}

const coarse = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

/** A press on a card's title: Cmd/Ctrl toggles it in the selection, Shift takes the range, a tap while picking on a
 * touch screen adds it; else it opens. */
function pressCard(e: Pick<MouseEvent, 'metaKey' | 'ctrlKey' | 'shiftKey'>, id: string, h: CardHandlers & Picking) {
  const { onSelect } = h;
  if (onSelect && (e.metaKey || e.ctrlKey || e.shiftKey || (h.showPick === true && coarse()))) {
    onSelect(id, e.shiftKey);
    return 'select';
  }
  h.onOpen(id);
  return 'open';
}

/** The status mark as the status picker's button (the agent's ring stands in while it works); a mark alone without one. */
function StatusFace({
  d,
  card,
  mark,
  onStatus,
}: {
  d: DocketBoard;
  card: DocketCard;
  mark: ReactNode;
  onStatus?: CardHandlers['onStatus'];
}) {
  if (!onStatus) return mark;
  const name = d.statuses.find((s) => s.id === card.status)?.name ?? 'none';
  return (
    <span {...stylex.props(styles.above)}>
      <button
        type="button"
        {...stylex.props(styles.face)}
        aria-label={`Status: ${name}`}
        aria-haspopup="dialog"
        onClick={() => {
          onStatus(card);
        }}
      >
        {mark}
      </button>
    </span>
  );
}

/** The card's selection box: it shows on hover or focus, and always once picking has begun. */
function PickBox({
  card,
  selected,
  showPick,
  onSelect,
}: { card: DocketCard } & Picking & Pick<CardHandlers, 'onSelect'>) {
  if (!onSelect) return null;
  return (
    <span {...stylex.props(styles.pick, (selected === true || showPick === true) && styles.pickShown)}>
      <Checkbox
        checked={selected === true}
        aria-label={`Select “${card.title}”`}
        onClick={(e) => {
          e.preventDefault();
          onSelect(card.id, e.shiftKey);
        }}
      />
    </span>
  );
}

const colorOf = (d: DocketBoard, name: string) =>
  d.labels.find((l) => l.name.toLowerCase() === name.toLowerCase())?.color ?? '';

/** The person it is assigned to, as a face (an agent shows as its own mark). */
function Assignee({ d, card }: { d: DocketBoard; card: DocketCard }) {
  const a = card.assignee;
  // someone in Linear who is not on the board, by name only
  const external = card.linearAssignee?.name ?? '';
  if (a?.kind !== 'person' && !external) return null;
  const name = a?.kind === 'person' ? assigneeName(a, card.assigneeName, d.me) : external;
  return (
    <span title={name}>
      <PersonMark name={a?.kind === 'person' ? card.assigneeName || a.email : external} size="tiny" />
      <SpokenOnly>{`Assigned to ${name}`}</SpokenOnly>
    </span>
  );
}

/** The card's properties as one row of quiet chips, those the display shows: priority, estimate, labels, the PR,
 * comments, sub-issues, the due date; where its run stands, and Blocked whatever the display says. */
function Chips({ d, card, display }: { d: DocketBoard; card: DocketCard; display: Display }) {
  const on = (p: CardProp) => display.props.includes(p);
  const run = card.stage && ((card.waitsOn !== 'you' && card.waitsOn !== 'stuck') || stuckQueued(card));
  const chips = [
    on('priority') && card.priority > 0 && (
      <span key="priority" {...stylex.props(styles.chip)}>
        <PriorityIcon priority={card.priority} label={`${PRIORITY_LABEL[card.priority]} priority`} size={13} />
      </span>
    ),
    on('estimate') && card.estimate !== null && d.scale.length > 0 && (
      <span key="estimate" {...stylex.props(styles.chip)} title="Estimate">
        <Icon name="hash" size={11} />
        {d.board.estimates === 'tshirt' ? estimateLabel(d, card.estimate) : card.estimate}
        <SpokenOnly>{` estimate ${estimateLabel(d, card.estimate)}`}</SpokenOnly>
      </span>
    ),
    ...(on('labels') ? card.labels : []).map((l) => (
      <LabelPill key={`label-${l}`} name={l} color={colorOf(d, l) || 'currentColor'} />
    )),
    on('pr') && card.pr && (
      <span key="pr" {...stylex.props(styles.chip)}>
        <PrLine card={card} />
      </span>
    ),
    run && <RunLine key="run" card={card} />,
    on('comments') && <Comments key="comments" card={card} />,
    on('subs') && <Subs key="subs" card={card} />,
    <Blocked key="blocked" card={card} />,
    on('due') && card.due && <DueChip key="due" due={card.due} />,
  ].filter(Boolean);
  if (!chips.length) return null;
  return <div {...stylex.props(styles.marks)}>{chips}</div>;
}

/** A card on the board, like Linear's: its identifier and who has it (a person's face, the agent's badge, a Linear
 * name's initials); its status (the agent's turning ring while it works) and title in two lines; a row of property
 * chips the display picks; when it was made; whom it waits on and a call that failed. A running card has the live
 * line along its foot. */
export function IssueCard({
  d,
  card,
  onOpen,
  onAssign,
  onSelect,
  onStatus,
  selected,
  showPick,
  handle,
  display = DEFAULT_DISPLAY,
  laid,
}: {
  d: DocketBoard;
  card: DocketCard;
  handle?: ReactNode;
  display?: Display;
  /** Its wrapper skips it out of view, so it must not skip itself first. */
  laid?: boolean;
} & CardHandlers &
  Picking) {
  const running = isRunning(card) && card.waitsOn === '';
  const job = d.jobs.some((j) => j.issue === card.id);
  const status = d.statuses.find((s) => s.id === card.status);
  const agent = card.assignee?.kind === 'agent';
  const toggle = onAssign && (() => onAssign(card));
  return (
    <div
      {...stylex.props(
        stylex.defaultMarker(),
        styles.card,
        laid !== true && styles.offView,
        card.waitsOn === 'you' && styles.cardYou,
        card.waitsOn === 'stuck' && styles.cardStuck,
        selected === true && styles.cardPicked,
      )}
    >
      <div {...stylex.props(styles.top)}>
        {/* a phone's grip to reorder it, inside the card so the card keeps the page's edges */}
        {handle && <span {...stylex.props(styles.above, styles.handle)}>{handle}</span>}
        {(showPick === true || selected === true) && (
          <PickBox card={card} selected={selected} showPick onSelect={onSelect} />
        )}
        <span {...stylex.props(styles.key)}>{card.identifier}</span>
        <SyncMark card={card} short />
        <span {...stylex.props(styles.grow)} />
        <span {...stylex.props(styles.above)}>
          <Assignee d={d} card={card} />
          {agent ? (
            <AgentToggle card={card} onToggle={toggle} face />
          ) : (
            toggle && (
              <span {...stylex.props(styles.offer)}>
                <AgentToggle card={card} onToggle={toggle} />
              </span>
            )
          )}
        </span>
      </div>
      <div {...stylex.props(styles.titleRow)}>
        <span {...stylex.props(styles.titleMark)}>
          <StatusFace
            d={d}
            card={card}
            onStatus={onStatus}
            mark={
              running ? (
                <TaskRing state="working" label="An agent works on it" size={15} />
              ) : (
                <StatusMark status={status} size={15} decorative={!!onStatus} />
              )
            }
          />
        </span>
        <button
          type="button"
          {...stylex.props(styles.open)}
          onClick={(e) => {
            pressCard(e, card.id, { onOpen, onSelect, showPick });
          }}
        >
          <span data-open={card.id} {...stylex.props(styles.clamp)}>
            {card.title}
          </span>
        </button>
      </div>
      <Chips d={d} card={card} display={display} />
      {display.props.includes('created') && (
        <span {...stylex.props(styles.created)}>Created {dayMonth(ymd(new Date(card.created)))}</span>
      )}
      {(card.waitsOn || job) && (
        <div {...stylex.props(styles.foot)}>
          <Waits card={card} />
          <JobLine d={d} card={card} />
        </div>
      )}
      {running && <LiveLine />}
    </div>
  );
}

/** A card as one dense row of the list: priority, status, identifier, title, labels, then its marks, run, person and
 * the agent's mark (the title over them on a phone). */
export function IssueRow({
  d,
  card,
  status,
  onOpen,
  onAssign,
  onSelect,
  onStatus,
  selected,
  showPick,
}: { d: DocketBoard; card: DocketCard; status: DocketStatus | undefined } & CardHandlers & Picking) {
  const running = isRunning(card) && card.waitsOn === '';
  const agent = card.assignee?.kind === 'agent' ? card.assigneeName || card.assignee.agent : '';
  const urgent = card.waitsOn === 'you' || card.waitsOn === 'stuck';
  const failed = d.jobs.some((j) => j.issue === card.id && j.job.state === 'failed');
  return (
    <div {...stylex.props(stylex.defaultMarker(), styles.row, showPick === true && styles.rowPicking)}>
      <span {...stylex.props(styles.rowPick, showPick === true && styles.rowPickShown)}>
        <PickBox card={card} selected={selected} showPick={showPick} onSelect={onSelect} />
      </span>
      <span {...stylex.props(styles.rowPrio)}>
        <PriorityIcon priority={card.priority} label={`${PRIORITY_LABEL[card.priority]} priority`} size={14} />
      </span>
      <span {...stylex.props(styles.rowStatus)}>
        <StatusFace
          d={d}
          card={card}
          onStatus={onStatus}
          mark={<StatusMark status={status} decorative={!!onStatus} />}
        />
      </span>
      <span {...stylex.props(styles.key, styles.rowKey)}>{card.identifier}</span>
      <button
        type="button"
        {...stylex.props(styles.open, styles.rowTitle)}
        onClick={(e) => {
          pressCard(e, card.id, { onOpen, onSelect, showPick });
        }}
      >
        <span data-open={card.id} {...stylex.props(styles.clamp, styles.clampOne)}>
          {card.title}
        </span>
      </button>
      <span {...stylex.props(styles.rowMarks)}>
        {card.labels.map((l) => (
          <LabelPill key={l} name={l} color={colorOf(d, l) || 'currentColor'} />
        ))}
      </span>
      <span {...stylex.props(styles.rowMeta)}>
        {urgent && (
          <span {...stylex.props(styles.rowPhoneOnly, styles[card.waitsOn as 'you' | 'stuck'])}>
            <Icon name={card.waitsOn === 'you' ? 'alert' : 'close'} size={15} />
            <SpokenOnly>{WAITS_LABEL[card.waitsOn as 'you' | 'stuck']}</SpokenOnly>
          </span>
        )}
        {failed && !urgent && (
          <span {...stylex.props(styles.rowPhoneOnly, styles.bad)}>
            <Icon name="alert" size={15} />
            <SpokenOnly>A call failed</SpokenOnly>
          </span>
        )}
        {card.priority > 0 && (
          <span {...stylex.props(styles.rowPhoneOnly)}>
            <PriorityIcon priority={card.priority} label={`${PRIORITY_LABEL[card.priority]} priority`} size={15} />
          </span>
        )}
        <span {...stylex.props(styles.rowDeskOnly)}>
          <Waits card={card} />
          {(!urgent || stuckQueued(card)) && <RunLine card={card} />}
          {card.pr && <PrLine card={card} />}
          <JobLine d={d} card={card} />
          <SyncMark card={card} />
          <Subs card={card} />
          <Comments card={card} />
          <Blocked card={card} />
          <DueChip due={card.due} />
          <AgeIn card={card} />
        </span>
        <span {...stylex.props(styles.above)}>
          <Assignee d={d} card={card} />
          <span {...stylex.props(styles.rowDeskOnly)}>
            <AgentToggle card={card} onToggle={onAssign && (() => onAssign(card))} />
          </span>
          {agent && (
            <span {...stylex.props(styles.rowPhoneOnly)}>
              <AgentMark name={agent} size="tiny" />
              <SpokenOnly>{`Assigned to ${agent}`}</SpokenOnly>
            </span>
          )}
        </span>
      </span>
      {running && <LiveLine />}
    </div>
  );
}

/** What a long press (or right-click) on a card offers: moving it without a drag, and its quick actions (a viewer
 * only opens it). */
export function cardActions(
  card: DocketCard,
  statuses: DocketStatus[],
  act: {
    open: () => void;
    move?: (status: string) => void;
    assign?: () => void;
    select?: () => void;
    selected?: boolean;
  },
): RowAction[] {
  const { move, assign } = act;
  return [
    { label: 'Open', icon: 'forward', onSelect: act.open },
    ...(act.select ? [{ label: act.selected ? 'Deselect' : 'Select', icon: 'check', onSelect: act.select }] : []),
    ...(move
      ? statuses
          .filter((s) => s.id !== card.status)
          .map((s) => ({
            label: `Move to ${s.name}`,
            icon: 'forward',
            onSelect: () => {
              move(s.id);
            },
          }))
      : []),
    ...(assign
      ? [
          {
            label: card.assignee?.kind === 'agent' ? 'Take off the agent' : 'Assign to your agent',
            icon: 'bot',
            onSelect: assign,
          },
        ]
      : []),
  ];
}

const steps = stylex.create({
  list: {
    display: 'grid',
    gridAutoFlow: 'column',
    gridAutoColumns: 'minmax(0, 1fr)',
    gap: space.xs,
    margin: 0,
    padding: 0,
    listStyle: 'none',
  },
  step: {
    display: 'grid',
    gap: space.xxs,
    fontFamily: font.sans,
    fontSize: type.footnote,
    color: colors.faint,
    minWidth: 0,
  },
  bar: { height: 4, borderRadius: radius.pill, backgroundColor: colors.line },
  done: { backgroundColor: colors.ok },
  now: { backgroundColor: colors.info },
  waits: { backgroundColor: colors.warn },
  failed: { backgroundColor: colors.bad },
  label: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  labelNow: { color: colors.fg, fontWeight: 600 },
});

/** An agent's run as steps (Plan → Work → PR → Review → Merge): the done ones green, the one it is on in its tone. */
export function RunSteps({
  names,
  at,
  tone,
}: {
  names: readonly string[];
  at: number;
  tone: 'now' | 'waits' | 'failed';
}) {
  return (
    <ol {...stylex.props(steps.list)} aria-label="Progress">
      {names.map((s, i) => (
        <li key={s} {...stylex.props(steps.step)} aria-current={i === at ? 'step' : undefined}>
          <span {...stylex.props(steps.bar, i < at && steps.done, i === at && steps[tone])} />
          <span {...stylex.props(steps.label, i === at && steps.labelNow)}>{s}</span>
        </li>
      ))}
    </ol>
  );
}
