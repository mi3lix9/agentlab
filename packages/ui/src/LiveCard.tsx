import * as stylex from '@stylexjs/stylex';
import { Icon } from 'liquid-glass-ui-sdk';
import { colors, duration, font, glass, layer, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ReactNode } from 'react';
import { Link } from 'react-router';

// One live process, as a Live Activity: what runs, the step it is on (its line changes in place as it streams), how
// far along, and for how long. The other card a screen may have (DESIGN.md).

const rise = stylex.keyframes({
  from: { opacity: 0, transform: 'translateY(6px)' },
  to: { opacity: 1, transform: 'none' },
});
const sweep = stylex.keyframes({ from: { transform: 'translateX(-100%)' }, to: { transform: 'translateX(100%)' } });

const styles = stylex.create({
  card: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: space.lg,
    rowGap: space.sm,
    padding: space.xl,
    borderRadius: radius.md,
    backgroundColor: colors.panel,
    color: colors.fg,
    textDecoration: 'none',
    fontFamily: font.sans,
    minWidth: 0,
    WebkitTapHighlightColor: 'transparent',
    transitionProperty: 'transform',
    transitionDuration: duration.quick,
    transform: { default: 'none', ':active': 'scale(0.985)' },
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.focus}` },
  },
  // a card that is a button: left-aligned like the link, no border
  button: { borderWidth: 0, width: '100%', textAlign: 'start', cursor: 'pointer', boxSizing: 'border-box' },
  body: { display: 'grid', gap: 2, minWidth: 0 },
  title: {
    fontSize: type.headline,
    fontWeight: 600,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  // the line that streams: each new step rises into place
  step: {
    fontSize: type.subhead,
    color: colors.info,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    animationName: rise,
    animationDuration: duration.slow,
    animationTimingFunction: 'cubic-bezier(0.2, 0.9, 0.3, 1)',
  },
  waits: { color: colors.warn },
  held: { color: colors.muted },
  // a held run's line says what it waits for and when it starts: it may take two lines rather than lose the time
  heldWraps: {
    whiteSpace: 'normal',
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 2,
  },
  stuck: { color: colors.bad },
  paused: { backgroundColor: colors.infoSoft },
  stuckSeg: { backgroundColor: colors.bad },
  end: { display: 'grid', justifyItems: 'end', gap: 2 },
  elapsed: { fontSize: type.footnote, color: colors.muted, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
  chevron: { color: colors.faint },
  // how far along: a segment per step, the current one sweeping while it works
  track: {
    gridColumnStart: 1,
    gridColumnEnd: -1,
    display: 'grid',
    gridAutoFlow: 'column',
    gridAutoColumns: '1fr',
    gap: 3,
  },
  seg: { position: 'relative', height: 4, borderRadius: 2, backgroundColor: colors.idleSoft, overflow: 'hidden' },
  done: { backgroundColor: colors.info },
  now: {
    backgroundColor: { default: colors.infoSoft },
    '::after': {
      content: '""',
      position: 'absolute',
      inset: 0,
      backgroundColor: colors.info,
      animationName: { default: sweep, [media.still]: 'none' },
      animationDuration: '1.6s',
      animationIterationCount: 'infinite',
      animationTimingFunction: 'ease-in-out',
    },
  },
  labels: {
    gridColumnStart: 1,
    gridColumnEnd: -1,
    display: 'grid',
    gridAutoFlow: 'column',
    gridAutoColumns: 'minmax(0, 1fr)',
    gap: 3,
    fontSize: type.footnote,
    color: colors.muted,
  },
  // a narrow phone clips a long step name rather than running it into the next
  label: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', paddingInlineEnd: 2 },
  labelNow: { color: colors.fg, fontWeight: 600 },
});

// The step's colour: amber when it waits on you, grey while held, red when stuck; the info blue while it works. A held
// run's line may wrap.
const stepTone = (waiting: boolean | undefined, held: LiveCardProps['held']) => [
  waiting && styles.waits,
  held === 'paused' && styles.held,
  held === 'stuck' && styles.stuck,
  held !== undefined && styles.heldWraps,
];

interface LiveCardProps {
  mark: ReactNode;
  title: string;
  /** Where it stands now, in a line: it changes in place as the work goes on. */
  step: string;
  /** It waits on someone rather than working. */
  waiting?: boolean;
  /** It is held before it starts: paused until something passes (its step holds still), or stuck (in red). */
  held?: 'paused' | 'stuck' | undefined;
  elapsed?: string;
  /** The steps it goes through and the one it is on (0-based). */
  steps?: readonly string[];
  at?: number;
  /** Where it opens; none on the page it is about. */
  to?: string;
  /** Opens it by an action (a chat in T3) instead of a page. */
  onOpen?: (() => void) | undefined;
}

export function LiveCard({ mark, title, step, waiting, held, elapsed, steps, at = 0, to, onOpen }: LiveCardProps) {
  const still = waiting === true || held !== undefined;
  const body = (
    <>
      {mark}
      <span {...stylex.props(styles.body)}>
        <span {...stylex.props(styles.title)}>{title}</span>
        <span key={step} aria-live="polite" {...stylex.props(styles.step, ...stepTone(waiting, held))}>
          {step}
        </span>
      </span>
      <span {...stylex.props(styles.end)}>
        {(to || onOpen) && <Icon name="forward" {...stylex.props(styles.chevron)} />}
        {elapsed && <span {...stylex.props(styles.elapsed)}>{elapsed}</span>}
      </span>
      {steps && steps.length > 1 && (
        <>
          <span aria-hidden {...stylex.props(styles.track)}>
            {steps.map((s, i) => (
              <span
                key={s}
                {...stylex.props(
                  styles.seg,
                  i < at && styles.done,
                  i === at && !still && styles.now,
                  i === at && waiting && styles.done,
                  i === at && held === 'paused' && styles.paused,
                  i === at && held === 'stuck' && styles.stuckSeg,
                )}
              />
            ))}
          </span>
          <span aria-hidden {...stylex.props(styles.labels)}>
            {steps.map((s, i) => (
              <span key={s} {...stylex.props(styles.label, i === at && styles.labelNow)}>
                {s}
              </span>
            ))}
          </span>
        </>
      )}
    </>
  );
  if (onOpen)
    return (
      <button type="button" onClick={onOpen} {...stylex.props(styles.card, styles.button)}>
        {body}
      </button>
    );
  return to ? (
    <Link to={to} {...stylex.props(styles.card)}>
      {body}
    </Link>
  ) : (
    <section {...stylex.props(styles.card)}>{body}</section>
  );
}

const pin = stylex.create({
  // on a phone just above the tab bar; on a desktop at the foot of the sidebar (248 wide, space.md from the window's
  // edge), inside it as its items are
  dock: {
    position: 'fixed',
    zIndex: layer.bar,
    left: { default: space.md, [media.desktop]: `calc(${space.md} * 2)` },
    right: { default: space.md, [media.desktop]: 'auto' },
    bottom: { default: 'calc(env(safe-area-inset-bottom) + 84px)', [media.desktop]: `calc(${space.md} * 2)` },
    width: { default: 'auto', [media.desktop]: `calc(248px - ${space.md} * 2)` },
    maxWidth: 480,
    marginInline: { default: 'auto', [media.desktop]: 0 },
    transitionProperty: 'transform, opacity, visibility',
    transitionDuration: '180ms',
    transitionTimingFunction: 'cubic-bezier(0.2, 0.9, 0.3, 1)',
  },
  away: { transform: 'translateY(28px)', opacity: 0, visibility: 'hidden' },
  pill: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr) auto',
    alignItems: 'center',
    gap: space.md,
    minHeight: 48,
    boxSizing: 'border-box',
    paddingBlock: space.sm,
    paddingInline: space.md,
    borderRadius: 16,
    backgroundColor: glass.solid,
    boxShadow: glass.shadow,
    color: colors.fg,
    textDecoration: 'none',
    fontFamily: font.sans,
    WebkitTapHighlightColor: 'transparent',
    transitionProperty: 'transform',
    transitionDuration: duration.quick,
    transform: { default: 'none', ':active': 'scale(0.985)' },
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.focus}` },
  },
  button: { borderWidth: 0, width: '100%', textAlign: 'start', cursor: 'pointer' },
  text: { display: 'grid', minWidth: 0 },
  title: {
    fontSize: type.subhead,
    fontWeight: 600,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  more: { fontSize: type.footnote, color: colors.muted, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
});

/** The live process pinned over every screen, as a Live Activity stays on the lock screen: the first one, and how many
 * more run. */
export function LivePin({ live, more, away }: { live: LiveCardProps & { to: string }; more: number; away?: boolean }) {
  const inside = (
    <>
      {live.mark}
      <span {...stylex.props(pin.text)}>
        <span {...stylex.props(pin.title)}>{live.title}</span>
        <span key={live.step} aria-live="polite" {...stylex.props(styles.step, ...stepTone(live.waiting, live.held))}>
          {live.step}
        </span>
      </span>
      <span {...stylex.props(pin.more)}>{more > 0 ? `+${more}` : live.elapsed}</span>
    </>
  );
  return (
    <div data-live-pin {...stylex.props(pin.dock, away && pin.away)}>
      {live.onOpen ? (
        <button type="button" onClick={live.onOpen} {...stylex.props(pin.pill, pin.button)}>
          {inside}
        </button>
      ) : (
        <Link to={live.to} {...stylex.props(pin.pill)}>
          {inside}
        </Link>
      )}
    </div>
  );
}
