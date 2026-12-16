import * as stylex from '@stylexjs/stylex';
import { colors, duration, font, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { Pull } from '@agentlab/core/hub-companions';
import { changeSize, chipLabels, metaLine, metaShort, type StateWord } from '@/features/reviews/utils/pulls';
import {
  Button,
  Checkbox,
  ContextActions,
  Icon,
  PersonMark,
  RowMenu,
  Status,
  SwipeRow,
  Tag,
  type RowAction,
} from '@agentlab/ui';

// A pull request as a row: its author, title, a meta line and chips for labels. On a desktop Review and Watch wait at
// the row's end for a hover or the keys (a state, once there is one, takes their place and opens it); a phone's row
// keeps its states under the line and reaches both by a swipe, a long press or its menu.

const MARK = 30;
const INSET = `calc(${space.xl} + ${MARK}px + ${space.lg})`;
// a state chip at the row's end stops growing at these widths; a longer state is clipped, its title says it whole
const REVIEW_CHIP_MAX = 'clamp(9.5rem, 18vw, 17rem)';
const WATCH_CHIP_MAX = 'clamp(8rem, 14vw, 12.5rem)';

const styles = stylex.create({
  item: { listStyle: 'none', minWidth: 0 },
  row: {
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: `${MARK}px minmax(0, 1fr) auto`,
    alignItems: 'center',
    columnGap: space.lg,
    minHeight: { default: 64, [media.desktop]: 56 },
    paddingBlock: space.md,
    paddingInline: space.xl,
    backgroundColor: {
      default: colors.panel,
      ':hover': { default: null, [media.hover]: colors.hover },
      ':has(:focus-visible)': colors.hover,
    },
    // the row the keys are in is ringed whole, as the kit's rows are
    boxShadow: { default: 'none', ':has([data-pull-open]:focus-visible)': `inset 0 0 0 2px ${colors.focus}` },
    minWidth: 0,
  },
  // the hairline between rows, inset past the mark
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
  mark: { alignSelf: 'start', display: 'grid', placeItems: 'center', paddingBlockStart: 2 },
  // the author's face and the row's selection box share the mark's place: the box takes it on a hover, a focus, and
  // always once picking has begun
  face: {
    gridRow: 1,
    gridColumn: 1,
    display: 'flex',
    transitionProperty: 'opacity',
    transitionDuration: duration.quick,
  },
  // a row that can be picked gives its face up to the box under a pointer's hover or a key's focus (a finger has no hover)
  faceYields: {
    opacity: {
      default: 1,
      [stylex.when.ancestor(':hover')]: 0,
      [stylex.when.ancestor(':has([data-pull-pick]:focus-visible)')]: 0,
      [media.coarse]: 1,
    },
  },
  faceGone: { opacity: 0 },
  picker: {
    gridRow: 1,
    gridColumn: 1,
    position: 'relative',
    zIndex: 1,
    display: 'flex',
    opacity: {
      default: 0,
      [stylex.when.ancestor(':hover')]: 1,
      ':focus-within': 1,
      [media.coarse]: 0,
    },
    transitionProperty: 'opacity',
    transitionDuration: duration.quick,
  },
  pickerShown: { opacity: 1 },
  text: { display: 'grid', gap: space.xxs, minWidth: 0 },
  // the title opens the review (or the pull request); its ::after stretches over the row so a click anywhere does
  title: {
    appearance: 'none',
    display: '-webkit-box',
    WebkitLineClamp: { default: 2, [media.desktop]: 1 },
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
    padding: 0,
    margin: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.fg,
    fontFamily: font.sans,
    fontSize: type.body,
    fontWeight: 500,
    lineHeight: 1.3,
    letterSpacing: '-.01em',
    textAlign: 'start',
    textDecoration: 'none',
    cursor: 'pointer',
    overflowWrap: 'anywhere',
    '::after': { content: '""', position: 'absolute', inset: 0 },
    outline: 'none',
  },
  // on a desktop the labels follow the title; it gives way to them
  titleLine: { display: 'flex', alignItems: 'center', gap: space.md, minWidth: 0 },
  titleShrinks: { minWidth: 0, flexShrink: 1 },
  meta: {
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    minWidth: 0,
    fontFamily: font.sans,
    fontSize: type.subhead,
    lineHeight: 1.35,
    color: colors.faint,
  },
  metaText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: { default: 'normal', [media.desktop]: 'nowrap' },
  },
  noShrink: { flexShrink: 0 },
  chips: { display: 'flex', alignItems: 'center', gap: space.xs, flexShrink: 0 },
  // a phone's second line: where the review and the watch stand, then the labels
  states: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space.lg,
    rowGap: space.xs,
    fontFamily: font.sans,
    fontSize: type.subhead,
    color: colors.muted,
  },
  trail: { position: 'relative', zIndex: 1, display: 'flex', alignItems: 'center', gap: space.sm },
  // a desktop's end of the row: the review, the watch and the menu in one tight cluster, flush right; a part with nothing to show takes no room
  cluster: { justifyContent: 'flex-end', minWidth: 0 },
  slot: { display: 'flex', alignItems: 'center', gap: space.sm, minWidth: 0 },
  reviewMax: { maxWidth: REVIEW_CHIP_MAX },
  watchMax: { maxWidth: WATCH_CHIP_MAX },
  // Review and Watch wait for a hover or focus in the row (a finger has no hover: it sees them always); until then they
  // take no room, so what the row shows sits flush against its menu
  offer: {
    display: 'flex',
    // the unseen button grows leftward, never past the row's edge
    justifyContent: 'flex-end',
    // clipped, not overflow:hidden, so the unseen button stays a real control for the keys
    clipPath: {
      default: 'inset(0 100% 0 0)',
      ':focus-within': 'none',
      [stylex.when.ancestor(':hover')]: 'none',
      [stylex.when.ancestor(':focus-within')]: 'none',
      [media.coarse]: 'none',
    },
    maxWidth: {
      default: 0,
      ':focus-within': 240,
      [stylex.when.ancestor(':hover')]: 240,
      [stylex.when.ancestor(':focus-within')]: 240,
      [media.coarse]: 240,
    },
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
  // a state of the row that opens something: a quiet outlined chip, as a card's property
  chip: {
    appearance: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    height: 28,
    minWidth: 0,
    maxWidth: '100%',
    paddingInline: space.md,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    color: colors.fg,
    fontFamily: font.sans,
    fontSize: type.footnote,
    textDecoration: 'none',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineColor: colors.focus,
  },
  // a state with nowhere to go (a review just asked for) is no button
  still: { cursor: 'default', backgroundColor: 'transparent' },
  detail: { color: colors.muted },
  // in a chip the detail gives way to the slot's width
  clipped: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  keepWord: { flexShrink: 0 },
});

/** A state of the row, drawn as a dot and its words; `clip`: the words stay, the detail is cut with an ellipsis. */
function StateText({ s, clip }: { s: StateWord; clip?: boolean }) {
  return (
    <>
      <span {...stylex.props(clip && styles.keepWord)}>
        <Status tone={s.tone} live={s.live} toned={s.toned}>
          {s.word}
        </Status>
      </span>
      {s.detail && <span {...stylex.props(styles.detail, clip && styles.clipped)}>{` · ${s.detail}`}</span>}
    </>
  );
}

/** A state that opens where it is told: the review, or the watch's page. */
function StateChip({ s, title, to, onPress }: { s: StateWord; title: string; to?: string; onPress?: () => void }) {
  const whole = `${title}: ${[s.word, s.detail].filter(Boolean).join(' · ')}`;
  if (to)
    return (
      <Link to={to} title={whole} {...stylex.props(styles.chip)}>
        <StateText s={s} clip />
      </Link>
    );
  if (!onPress)
    return (
      <span title={whole} {...stylex.props(styles.chip, styles.still)}>
        <StateText s={s} clip />
      </span>
    );
  return (
    <button type="button" title={whole} onClick={onPress} {...stylex.props(styles.chip)}>
      <StateText s={s} clip />
    </button>
  );
}

function Offer({ children }: { children: ReactNode }) {
  return <span {...stylex.props(styles.offer)}>{children}</span>;
}

export interface PullRowProps {
  p: Pull;
  wide: boolean;
  first: boolean;
  ci: StateWord | null;
  review: StateWord | null;
  watch: StateWord | null;
  /** The page of the watch, when it has a state to open. */
  watchTo: string;
  /** What the review button says; null when no review can be asked for now. */
  reviewLabel: string | null;
  canWatch: boolean;
  busy: boolean;
  actions: RowAction[];
  /** The review's sheet; none while it has no review (the title then opens the pull request). */
  onOpen: (() => void) | undefined;
  onReview: () => void;
  onWatch: () => void;
  /** Null when the row can't be picked (no agent to watch it, or it is watched already). `picking`: a pick is under
   * way on the page, so the row shows its box, and a tap on it picks instead of opening. */
  pick: { picked: boolean; picking: boolean; onPick: (shift: boolean) => void } | null;
}

export function PullRow(row: PullRowProps) {
  const { p, wide, first, ci, review, watch, watchTo, reviewLabel, canWatch, busy, actions, onOpen, pick } = row;
  const { shown, more } = chipLabels(p);
  const picking = pick?.picking === true;
  const title =
    pick && picking ? (
      <button
        type="button"
        data-pull-open={p.id}
        aria-pressed={pick.picked}
        onClick={(e) => {
          pick.onPick(e.shiftKey);
        }}
        {...stylex.props(styles.title)}
      >
        {p.title}
      </button>
    ) : onOpen ? (
      <button type="button" data-pull-open={p.id} onClick={onOpen} {...stylex.props(styles.title)}>
        {p.title}
      </button>
    ) : (
      <a
        data-pull-open={p.id}
        href={p.url}
        target="_blank"
        rel="noreferrer"
        aria-label={`${p.title} (opens on GitHub)`}
        {...stylex.props(styles.title)}
      >
        {p.title}
      </a>
    );
  const hasChips = shown.length > 0 || more > 0;
  const chips = hasChips && (
    <span {...stylex.props(styles.chips)}>
      {shown.map((l) => (
        <Tag key={l}>{l}</Tag>
      ))}
      {more > 0 && <Tag>{`+${more}`}</Tag>}
    </span>
  );
  const body = (
    <div {...stylex.props(styles.row, !first && styles.divided)}>
      <span {...stylex.props(styles.mark)}>
        <span {...stylex.props(styles.face, pick && styles.faceYields, picking && styles.faceGone)}>
          <PersonMark name={p.author} src={p.avatar} />
        </span>
        {pick && (
          <span {...stylex.props(styles.picker, picking && styles.pickerShown)}>
            <Checkbox
              checked={pick.picked}
              data-pull-pick=""
              aria-label={`Select #${p.number} ${p.title}`}
              onClick={(e) => {
                e.preventDefault();
                pick.onPick(e.shiftKey);
              }}
            />
          </span>
        )}
      </span>
      <span {...stylex.props(styles.text)}>
        {wide ? (
          <span {...stylex.props(styles.titleLine)}>
            <span {...stylex.props(styles.titleShrinks)}>{title}</span>
            {chips}
          </span>
        ) : (
          title
        )}
        <span {...stylex.props(styles.meta)}>
          {wide && ci && (
            <span {...stylex.props(styles.noShrink)}>
              <Status tone={ci.tone} live={ci.live}>
                {ci.word}
              </Status>
            </span>
          )}
          <span title={`Updated ${p.updated}`} {...stylex.props(styles.metaText)}>
            {wide ? metaLine(p) : metaShort(p)}
          </span>
        </span>
        {!wide && (
          <span {...stylex.props(styles.states)}>
            {ci && (
              <span>
                <Status tone={ci.tone} live={ci.live}>
                  {ci.word}
                </Status>
              </span>
            )}
            <span>{changeSize(p)}</span>
            {review && (
              <span>
                <StateText s={review} />
              </span>
            )}
            {watch && (
              <span>
                <StateText s={watch} />
              </span>
            )}
            {chips}
          </span>
        )}
      </span>
      <span {...stylex.props(styles.trail, wide && styles.cluster)}>
        {wide && (review !== null || reviewLabel !== null) && (
          <span {...stylex.props(styles.slot, styles.reviewMax)}>
            {review && <StateChip s={review} title={`#${p.number}: the review`} onPress={onOpen} />}
            {reviewLabel && (
              <Offer>
                <Button
                  variant="gray"
                  size="sm"
                  loading={busy}
                  data-pull-review=""
                  title={`${reviewLabel} (R)`}
                  aria-label={`#${p.number}: ${reviewLabel}`}
                  onClick={row.onReview}
                >
                  <Icon name={review ? 'restart' : 'checklist'} />
                  {!review && 'Review'}
                </Button>
              </Offer>
            )}
          </span>
        )}
        {wide && (watch !== null || canWatch) && (
          <span {...stylex.props(styles.slot, styles.watchMax)}>
            {watch && <StateChip s={watch} title={`#${p.number}: the watch`} to={watchTo} />}
            {!watch && canWatch && (
              <Offer>
                <Button
                  variant="gray"
                  size="sm"
                  loading={busy}
                  data-pull-watch=""
                  title="Watch to production (W)"
                  aria-label={`#${p.number}: Watch to production`}
                  onClick={row.onWatch}
                >
                  <Icon name="eye" />
                  Watch
                </Button>
              </Offer>
            )}
          </span>
        )}
        <RowMenu label={`#${p.number}: actions`} actions={actions} />
      </span>
    </div>
  );
  const swipe = {
    leading: reviewLabel
      ? [{ label: 'Review', icon: <Icon name="checklist" />, tone: 'accent' as const, onAction: row.onReview }]
      : [],
    trailing:
      !watch && canWatch
        ? [{ label: 'Watch', icon: <Icon name="eye" />, tone: 'info' as const, onAction: row.onWatch }]
        : [],
  };
  return (
    <li data-pull={p.id} {...stylex.props(styles.item, stylex.defaultMarker())}>
      <ContextActions actions={actions}>
        {!wide && !picking && (swipe.leading.length > 0 || swipe.trailing.length > 0) ? (
          <SwipeRow leading={swipe.leading} trailing={swipe.trailing} hover={false}>
            {body}
          </SwipeRow>
        ) : (
          body
        )}
      </ContextActions>
    </li>
  );
}
