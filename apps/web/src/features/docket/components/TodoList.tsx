import * as stylex from '@stylexjs/stylex';
import { Button, Count, EmptyState, Icon, SwipeRow, useRevealRow } from 'liquid-glass-ui-sdk';
import { colors, duration, font, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { memo, useCallback, useMemo, useState, type ReactNode } from 'react';
import type { IssueCard as DocketCard, Status as DocketStatus } from '@agentlab/core/docket';
import { useFolded } from '@/features/docket/utils/docketPrefs';
import { myAgent } from '@/features/docket/utils/docket';
import { canHandOff, RECENT_DAYS, todoLine, todoSections, type TodoSection } from '@/features/docket/utils/todo';
import { useNowFor, AgentMark, PageSheet, ContextActions, type RowAction } from '@agentlab/ui';
import type { BoardProps } from './IssueBoard';
import { cardActions, SpokenOnly } from './IssueCard';
import { StatusMark, TaskRing } from './IssueMarks';
// the ring's column and the gap after it: a row's hairline starts past them, as iOS insets its separators
const RING = 24;
const INSET = `calc(${space.xl} + ${RING}px + ${space.lg})`;
const ROWS = 20;
const MORE_ROWS = 100;

const styles = stylex.create({
  // one readable column on a desktop, the page's width on a phone
  list: { display: 'grid', gap: space.xxxl, width: '100%', maxWidth: 760, marginInline: 'auto', minWidth: 0 },
  section: { display: 'grid', gap: space.sm, minWidth: 0 },
  // the section's head folds it: its status, name and count, a chevron at the end
  head: {
    appearance: 'none',
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    width: '100%',
    minHeight: 44,
    margin: 0,
    paddingBlock: 0,
    paddingInline: space.xs,
    borderWidth: 0,
    borderRadius: radius.md,
    // a hover tints it only where a pointer hovers: a tap on a phone leaves no tint behind
    backgroundColor: { default: 'transparent', ':hover': { default: null, [media.hover]: colors.hover } },
    color: colors.fg,
    fontFamily: font.sans,
    textAlign: 'start',
    cursor: 'pointer',
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineColor: colors.focus,
    outlineOffset: -2,
  },
  headIcon: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 18, flexShrink: 0 },
  you: { color: colors.warn },
  headTitle: { fontSize: type.headline, fontWeight: 600 },
  headNote: { fontSize: type.footnote, color: colors.faint, display: { default: 'none', [media.desktop]: 'inline' } },
  grow: { flexGrow: 1 },
  chevron: {
    display: 'flex',
    color: colors.faint,
    transitionProperty: 'transform',
    transitionDuration: duration.base,
  },
  chevronFolded: { transform: 'rotate(-90deg)' },
  box: { borderRadius: radius.lg, backgroundColor: colors.panel, overflow: 'hidden', minWidth: 0 },
  rows: { margin: 0, padding: 0, listStyle: 'none' },
  item: { contentVisibility: 'auto', containIntrinsicSize: 'auto 64px' },
  row: {
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: `${RING}px minmax(0, 1fr) auto`,
    alignItems: 'center',
    columnGap: space.lg,
    minHeight: { default: 56, [media.coarse]: 64 },
    paddingBlock: space.md,
    paddingInline: space.xl,
    backgroundColor: { default: colors.panel, ':hover': { default: null, [media.hover]: colors.hover } },
    minWidth: 0,
  },
  // the hairline between rows, inset past the ring; it moves with the row as it is swiped
  divided: {
    '::before': {
      content: '""',
      position: 'absolute',
      top: 0,
      insetInlineStart: INSET,
      insetInlineEnd: 0,
      height: 1,
      backgroundColor: colors.separator,
    },
  },
  ring: { display: 'flex', alignItems: 'center', justifyContent: 'center', alignSelf: 'start', paddingBlockStart: 1 },
  ringButton: {
    appearance: 'none',
    position: 'relative',
    zIndex: 1,
    display: 'grid',
    placeItems: 'center',
    padding: 0,
    margin: `calc(-1 * ${space.sm})`,
    width: 40,
    height: 40,
    borderWidth: 0,
    borderRadius: radius.pill,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    color: 'inherit',
    cursor: 'pointer',
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineColor: colors.focus,
  },
  text: { display: 'grid', gap: 2, minWidth: 0 },
  // the title opens the issue; its ::after stretches over the row so a tap anywhere does
  title: {
    appearance: 'none',
    padding: 0,
    margin: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.fg,
    fontFamily: font.sans,
    fontSize: type.body,
    fontWeight: 400,
    lineHeight: 1.3,
    letterSpacing: '-.01em',
    textAlign: 'start',
    cursor: 'pointer',
    overflowWrap: 'anywhere',
    '::after': { content: '""', position: 'absolute', inset: 0 },
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineColor: colors.focus,
    outlineOffset: 2,
  },
  clamp: { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
  titleDone: { color: colors.muted },
  line: {
    fontFamily: font.sans,
    fontSize: type.subhead,
    lineHeight: 1.35,
    color: colors.faint,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  // a line that says what a run waits for ends in its time: it takes a second line before cutting that off
  lineWraps: { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', whiteSpace: 'normal' },
  lineWarn: { color: colors.warn },
  lineBad: { color: colors.bad },
  lead: { fontWeight: 600 },
  // its trailing controls sit over the stretched title
  trail: { position: 'relative', zIndex: 1, display: 'flex', alignItems: 'center', gap: space.sm },
  // the hand-off chip where a pointer hovers (a phone swipes or long-presses; its screen reader still finds the chip)
  handTouch: {
    position: { default: null, [media.coarse]: 'absolute' },
    width: { default: null, [media.coarse]: 1 },
    height: { default: null, [media.coarse]: 1 },
    overflow: { default: null, [media.coarse]: 'hidden' },
    clipPath: { default: null, [media.coarse]: 'inset(50%)' },
  },
  // the row after a long section's drawn ones that draws the next of them
  more: {
    appearance: 'none',
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    width: '100%',
    minHeight: 48,
    margin: 0,
    paddingBlock: 0,
    paddingInlineStart: INSET,
    paddingInlineEnd: space.xl,
    borderWidth: 0,
    backgroundColor: { default: 'transparent', ':hover': { default: null, [media.hover]: colors.hover } },
    color: colors.accent,
    fontFamily: font.sans,
    fontSize: type.subhead,
    fontWeight: 600,
    textAlign: 'start',
    cursor: 'pointer',
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineColor: colors.focus,
    outlineOffset: -2,
  },
  moreLeft: { color: colors.faint, fontWeight: 400 },
  answer: { display: 'grid', gap: space.lg, paddingBlockEnd: space.lg },
});

/** The person's work like an iOS list in Linear's sections: Needs you first, then In progress, To do, Backlog
 * (folded until opened) and Done of the last days, each a card of rows. A row's ring says where it stands and its line
 * what is next or how it ended; a tap opens it, a swipe right (or its Agent button, or a long press) hands it to the
 * person's agent. On a row that waits on them a swipe brings up what it asks (`answer` draws it); the answer is a tap
 * there, never the swipe. */
export function TodoList({
  onHandOff,
  answer,
  ...p
}: BoardProps & { onHandOff?: (card: DocketCard) => unknown; answer?: (card: DocketCard) => ReactNode }) {
  // the ask a swipe brought up, by when it was asked: answered (or a new one asked since), it goes
  const [answering, setAnswering] = useState<{ id: string; at: number } | null>(null);
  const asking = answering && p.cards.find((c) => c.id === answering.id);
  const onAnswer = (card: DocketCard) => {
    if (card.ask) setAnswering({ id: card.id, at: card.ask.at });
  };
  const failed = useMemo(
    () => new Set(p.d.jobs.filter((j) => j.job.state === 'failed').map((j) => j.issue)),
    [p.d.jobs],
  );
  const sections = useMemo(
    () => todoSections(p.cards, p.d.statuses, p.d.me, failed, p.now),
    [p.cards, p.d.statuses, p.d.me, failed, p.now],
  );
  const [folded, fold] = useFolded('todo.folded', ['backlog']);
  // how many rows each section draws: a long one (Done of a busy week) starts with ROWS and shows more on asking
  const [limits, setLimits] = useState<Partial<Record<string, number>>>({});
  const limit = (key: string) => limits[key] ?? ROWS;
  const showMore = useCallback((key: string) => {
    setLimits((l) => ({ ...l, [key]: (l[key] ?? ROWS) + MORE_ROWS }));
  }, []);
  useRevealRow((id) => {
    for (const s of sections) {
      const at = s.cards.findIndex((c) => c.id === id);
      if (at === -1) continue;
      if (at < limit(s.key)) return false;
      setLimits((l) => ({ ...l, [s.key]: at + MORE_ROWS }));
      return true;
    }
    return false;
  });
  if (sections.length === 0)
    return (
      <EmptyState
        icon={<Icon name={p.filtered ? 'search' : 'check'} />}
        tone={p.filtered ? 'idle' : 'ok'}
        title={p.filtered ? 'No issues match' : 'Nothing to do'}
        action={
          p.onCreate &&
          !p.filtered && (
            <Button variant="tinted" onClick={() => p.onCreate?.({})}>
              New issue
            </Button>
          )
        }
      >
        {p.filtered
          ? 'Clear a filter to see more.'
          : 'Issues for you and your agent show here: what needs you, what is in progress, and what is next.'}
      </EmptyState>
    );
  return (
    <div {...stylex.props(styles.list)}>
      {sections.map((s) => {
        const rest = s.cards.length - limit(s.key);
        return (
          <Section key={s.key} s={s} folded={folded.has(s.key)} onFold={fold}>
            <ul {...stylex.props(styles.rows)} aria-label={s.title}>
              {(rest > 0 ? s.cards.slice(0, limit(s.key)) : s.cards).map((card, i) => (
                <li key={card.id} data-card={card.id} {...stylex.props(styles.item)}>
                  <TodoRow
                    d={p.d}
                    card={card}
                    statuses={p.statuses}
                    first={i === 0}
                    failed={failed.has(card.id)}
                    onOpen={p.onOpen}
                    onMove={p.onMove}
                    onAssign={p.onAssign}
                    onStatus={p.onStatus}
                    onHandOff={onHandOff}
                    onAnswer={answer && onAnswer}
                  />
                </li>
              ))}
            </ul>
            {rest > 0 && (
              <button
                type="button"
                {...stylex.props(styles.more, styles.divided)}
                onClick={() => {
                  showMore(s.key);
                }}
              >
                {`Show ${Math.min(rest, MORE_ROWS)} more`}
                {rest > MORE_ROWS && <span {...stylex.props(styles.moreLeft)}>{`${rest} not shown`}</span>}
              </button>
            )}
          </Section>
        );
      })}
      {answer && (
        <PageSheet
          open={!!asking && asking.ask?.at === answering.at}
          onOpenChange={(o) => {
            if (!o) setAnswering(null);
          }}
          title={asking?.title ?? ''}
        >
          {asking && (
            <div {...stylex.props(styles.answer)}>
              {answer(asking)}
              <div>
                <Button
                  variant="plain"
                  size="sm"
                  onClick={() => {
                    setAnswering(null);
                    p.onOpen(asking.id);
                  }}
                >
                  Open the issue
                </Button>
              </div>
            </div>
          )}
        </PageSheet>
      )}
    </div>
  );
}

function Section({
  s,
  folded,
  onFold,
  children,
}: {
  s: TodoSection;
  folded: boolean;
  onFold: (key: string) => void;
  children: ReactNode;
}) {
  const id = `todo-${s.key}`;
  return (
    <section {...stylex.props(styles.section)} aria-label={s.title}>
      <button
        type="button"
        {...stylex.props(styles.head)}
        aria-expanded={!folded}
        aria-controls={id}
        onClick={() => {
          onFold(s.key);
        }}
      >
        <span {...stylex.props(styles.headIcon, s.key === 'you' && styles.you)}>
          {s.key === 'you' ? <Icon name="alert" size={15} /> : <StatusMark status={s.status} decorative />}
        </span>
        <span {...stylex.props(styles.headTitle)}>{s.title}</span>
        <Count n={s.cards.length} capsule />
        {s.key === 'done' && <span {...stylex.props(styles.headNote)}>Last {RECENT_DAYS} days</span>}
        <span {...stylex.props(styles.grow)} />
        <span {...stylex.props(styles.chevron, folded && styles.chevronFolded)}>
          <Icon name="down" size={16} />
        </span>
      </button>
      <div id={id} hidden={folded} {...stylex.props(styles.box)}>
        {children}
      </div>
    </section>
  );
}

const RING_WORD = {
  open: 'Open',
  started: 'Started',
  working: 'In progress',
  you: 'Needs you',
  stuck: 'Stuck',
  done: 'Done',
  canceled: 'Canceled',
} as const;

// a row draws again only when what it was given changes: a fold or another row's change leaves it be
const TodoRow = memo(function TodoRow({
  d,
  card,
  statuses,
  first,
  failed,
  onOpen,
  onMove,
  onAssign,
  onHandOff,
  onAnswer,
  onStatus,
}: Pick<BoardProps, 'd' | 'statuses' | 'onOpen' | 'onMove' | 'onAssign' | 'onStatus'> & {
  card: DocketCard;
  first: boolean;
  failed: boolean;
  onHandOff?: (card: DocketCard) => unknown;
  onAnswer?: (card: DocketCard) => void;
}) {
  const status: DocketStatus | undefined = d.statuses.find((s) => s.id === card.status);
  const job = failed ? d.jobs.find((j) => j.issue === card.id)?.job : undefined;
  // its line says how long ago it ended or when it is due: drawn again when that wording changes
  const now = useNowFor((n) => {
    const l = todoLine(card, status, n, job);
    return `${l.lead}|${l.rest}|${l.tone}`;
  });
  const line = todoLine(card, status, now, job);
  const agentId = myAgent(d);
  const agentName =
    d.assignable.find((a) => a.assignee.kind === 'agent' && a.assignee.agent === agentId)?.name || agentId;
  const hand = onHandOff && agentId && canHandOff(card, status) ? () => onHandOff(card) : undefined;
  const answer =
    onAnswer && card.ask?.to === d.me.email
      ? () => {
          onAnswer(card);
        }
      : undefined;
  const onAgent = card.assignee?.kind === 'agent' ? card.assigneeName || card.assignee.agent : '';
  const closed = line.ring === 'done' || line.ring === 'canceled';
  const open = () => {
    onOpen(card.id);
  };
  const actions: RowAction[] = [
    ...(answer ? [{ label: 'Answer…', icon: 'alert', onSelect: answer }] : []),
    ...(hand ? [{ label: `Hand to ${agentName}`, icon: 'bot', onSelect: () => void hand() }] : []),
    ...cardActions(card, statuses, {
      open,
      move: onMove && ((st) => void onMove(card.id, st, null)),
      // here the menu only takes an issue off an agent: handing one over is above
      assign: onAssign && onAgent ? () => void onAssign(card) : undefined,
    }),
  ];
  const ring = <TaskRing state={line.ring} label={RING_WORD[line.ring]} />;
  const swipe = answer
    ? { label: 'Answer', icon: <Icon name="alert" />, tone: 'warn' as const, onAction: answer }
    : hand
      ? { label: 'Agent', icon: <Icon name="bot" />, tone: 'accent' as const, onAction: () => void hand() }
      : null;
  const body = (
    <div {...stylex.props(styles.row, !first && styles.divided)}>
      <span {...stylex.props(styles.ring)}>
        {onStatus ? (
          <button
            type="button"
            {...stylex.props(styles.ringButton)}
            aria-label={`Status: ${status?.name ?? 'none'}`}
            aria-haspopup="dialog"
            onClick={() => {
              onStatus(card);
            }}
          >
            {ring}
          </button>
        ) : (
          ring
        )}
      </span>
      <span {...stylex.props(styles.text)}>
        <button type="button" {...stylex.props(styles.title)} onClick={open}>
          <span data-open={card.id} {...stylex.props(styles.clamp, closed && styles.titleDone)}>
            {card.title}
          </span>
        </button>
        {(line.lead || line.rest) && (
          <span
            {...stylex.props(
              styles.line,
              card.wait !== null && !closed && styles.lineWraps,
              line.tone === 'warn' && styles.lineWarn,
              line.tone === 'bad' && styles.lineBad,
            )}
          >
            {line.lead && <b {...stylex.props(styles.lead)}>{line.lead}</b>}
            {line.lead && line.rest ? ' · ' : ''}
            {line.rest}
          </span>
        )}
      </span>
      <span {...stylex.props(styles.trail)}>
        {onAgent && !closed && (
          <span title={onAgent}>
            <AgentMark name={onAgent} size="tiny" />
            <SpokenOnly>{`With ${onAgent}`}</SpokenOnly>
          </span>
        )}
        {hand && (
          <span {...stylex.props(styles.handTouch)}>
            <Button
              variant="gray"
              size="sm"
              aria-label={`Hand “${card.title}” to ${agentName}`}
              onClick={() => void hand()}
            >
              <Icon name="bot" />
              Agent
            </Button>
          </span>
        )}
      </span>
    </div>
  );
  return (
    <ContextActions actions={actions}>
      {swipe ? (
        <SwipeRow leading={[swipe]} hover={false}>
          {body}
        </SwipeRow>
      ) : (
        body
      )}
    </ContextActions>
  );
});
