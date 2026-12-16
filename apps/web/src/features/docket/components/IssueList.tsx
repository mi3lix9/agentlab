import * as stylex from '@stylexjs/stylex';
import { Button, Icon, SwipeRow } from 'liquid-glass-ui-sdk';
import { colors, font, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { memo, useMemo, useRef } from 'react';
import type { IssueCard as DocketCard, Status as DocketStatus } from '@agentlab/core/docket';
import { groupCards, isClosedType, ROLE_MEANS, type GroupBy, type SortBy } from '@/features/docket/utils/docket';
import { quickAdds, type BoardProps } from './IssueBoard';
import { cardActions, IssueRow } from './IssueCard';
import { StatusMark } from './IssueMarks';
import { captureFlip, ContextActions } from '@agentlab/ui';
import { useFlip } from '@agentlab/ui/motion';
import { WindowRows } from '@agentlab/ui/WindowRows';

// a group this long is drawn only near the view
const LONG = 80;

const styles = stylex.create({
  list: { display: 'grid', gap: space.xxxl, minWidth: 0 },
  group: { display: 'grid', gap: space.sm, minWidth: 0 },
  // the group's name stays in sight while its rows scroll under it
  head: {
    position: 'sticky',
    top: 0,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    minHeight: 32,
    paddingInline: space.xs,
    backgroundColor: colors.bg,
    fontFamily: font.sans,
    minWidth: 0,
  },
  name: { margin: 0, fontSize: type.headline, fontWeight: 600, color: colors.fg, whiteSpace: 'nowrap' },
  count: { fontSize: type.footnote, color: colors.faint, fontVariantNumeric: 'tabular-nums' },
  means: {
    display: { default: 'none', [media.desktop]: 'block' },
    fontSize: type.footnote,
    color: colors.faint,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },
  grow: { flexGrow: 1 },
  // every row draws its own top hairline; the box hides the first one
  box: {
    display: 'grid',
    borderRadius: radius.lg,
    backgroundColor: colors.panel,
    overflow: 'hidden',
    minWidth: 0,
  },
  body: { display: 'grid', marginBlockStart: -1, minWidth: 0 },
  rows: { margin: 0, padding: 0, listStyle: 'none' },
  // a long group lays out and paints only the rows near the view
  item: { contentVisibility: 'auto', containIntrinsicSize: { default: 'auto 49px', [media.desktop]: 'auto 41px' } },
  add: {
    display: { default: 'none', [media.desktop]: 'block' },
    padding: space.sm,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  // a desktop's line at the top of a status; a phone has the group's + for it
  addLine: {
    appearance: 'none',
    display: 'flex',
    alignItems: 'center',
    gap: space.xs,
    width: '100%',
    minHeight: 34,
    paddingInline: space.lg,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: { default: colors.line, ':hover': colors.line2 },
    backgroundColor: 'transparent',
    color: { default: colors.faint, ':hover': colors.fg },
    fontFamily: font.sans,
    fontSize: type.subhead,
    cursor: 'pointer',
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineColor: colors.focus,
  },
  empty: {
    margin: 0,
    paddingBlock: space.lg,
    paddingInline: space.xl,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    color: colors.faint,
    fontFamily: font.sans,
    fontSize: type.footnote,
  },
});

/** Dense rows like Linear's list, grouped by status (each open status with its add line), priority, assignee or
 * label, and sorted. On a phone a row swiped left opens its status. */
export function IssueList({ group, sort, ...p }: BoardProps & { group: GroupBy; sort: SortBy }) {
  const groups = useMemo(
    () => groupCards(p.cards, group, sort, p.statuses, p.d.me),
    [p.cards, group, sort, p.statuses, p.d.me],
  );
  const statusOf = useMemo(() => new Map(p.d.statuses.map((s) => [s.id, s])), [p.d.statuses]);
  // a row whose status changes slides to its new group
  const flipRoot = useRef<HTMLDivElement>(null);
  useFlip(flipRoot, p.cards);
  // the boxes show once anything is selected (a hover shows one on a desktop; a long press selects on a phone)
  const showPick = p.selected.length > 0;
  const { onCreate } = p;
  const row = (card: DocketCard) => (
    <ListRow
      d={p.d}
      card={card}
      status={statusOf.get(card.status)}
      statuses={p.statuses}
      onOpen={p.onOpen}
      onMove={p.onMove}
      onAssign={p.onAssign}
      onSelect={p.onSelect}
      onStatus={p.onStatus}
      selected={p.selected.includes(card.id)}
      showPick={showPick}
    />
  );
  return (
    <div ref={flipRoot} data-flip-root {...stylex.props(styles.list)}>
      {groups.map((g) => {
        const s = g.status;
        const means = s?.role ? ROLE_MEANS[s.role] : '';
        return (
          <section key={g.key} {...stylex.props(styles.group)} aria-label={g.label}>
            <div {...stylex.props(styles.head)}>
              {s && <StatusMark status={s} decorative />}
              <h2 {...stylex.props(styles.name)}>{g.label}</h2>
              <span {...stylex.props(styles.count)}>{g.cards.length}</span>
              {means && <span {...stylex.props(styles.means)}>{means}</span>}
              <span {...stylex.props(styles.grow)} />
              {onCreate && s && !isClosedType(s.type) && (
                <Button
                  variant="plain"
                  size="sm"
                  aria-label={`New issue in ${s.name}`}
                  onClick={() => {
                    onCreate({ status: s.id });
                  }}
                >
                  <Icon name="plus" />
                </Button>
              )}
            </div>
            <div {...stylex.props(styles.box)}>
              <div {...stylex.props(styles.body)}>
                {onCreate && s && quickAdds(s) && (
                  <div {...stylex.props(styles.add)}>
                    <button
                      type="button"
                      {...stylex.props(styles.addLine)}
                      aria-label={`Add an issue to ${s.name}`}
                      onClick={() => {
                        onCreate({ status: s.id });
                      }}
                    >
                      <Icon name="plus" size={15} />
                      Add an issue
                    </button>
                  </div>
                )}
                {g.cards.length === 0 && (
                  <p {...stylex.props(styles.empty)}>{p.filtered ? 'No issues match.' : `Nothing in ${g.label}.`}</p>
                )}
                {g.cards.length > LONG ? (
                  <WindowRows
                    label={g.label}
                    keys={g.cards.map((c) => c.id)}
                    estimate={45}
                    row={(i) => {
                      const card = g.cards[i];
                      return card && row(card);
                    }}
                  />
                ) : (
                  <ul {...stylex.props(styles.rows)} aria-label={g.label}>
                    {g.cards.map((card) => (
                      <li key={card.id} data-card={card.id} data-flip={card.id} {...stylex.props(styles.item)}>
                        {p.onStatus ? (
                          <SwipeRow
                            // a mouse has the row's own status mark
                            hover={false}
                            trailing={[
                              {
                                label: 'Status',
                                icon: <StatusMark status={statusOf.get(card.status)} decorative />,
                                tone: 'info',
                                onAction: () => p.onStatus?.(card),
                              },
                            ]}
                          >
                            {row(card)}
                          </SwipeRow>
                        ) : (
                          row(card)
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </section>
        );
      })}
    </div>
  );
}

// a row draws again only when what it was given changes: a filter redraws only the rows that come or go
const ListRow = memo(function ListRow({
  card,
  statuses,
  onMove,
  selected,
  ...p
}: Pick<BoardProps, 'd' | 'statuses' | 'onOpen' | 'onMove' | 'onAssign' | 'onSelect' | 'onStatus'> & {
  card: DocketCard;
  status: DocketStatus | undefined;
  selected: boolean;
  showPick: boolean;
}) {
  const { onAssign, onSelect } = p;
  return (
    <ContextActions
      actions={cardActions(card, statuses, {
        open: () => {
          p.onOpen(card.id);
        },
        move:
          onMove &&
          ((st) => {
            captureFlip();
            onMove(card.id, st, null);
          }),
        assign: onAssign && (() => onAssign(card)),
        select:
          onSelect &&
          (() => {
            onSelect(card.id, false);
          }),
        selected,
      })}
    >
      <IssueRow {...p} card={card} selected={selected} />
    </ContextActions>
  );
});
