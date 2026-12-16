import * as stylex from '@stylexjs/stylex';
import { Icon, Row, type IconName, type SwipeAction } from 'liquid-glass-ui-sdk';
import { colors, font, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ComponentProps, ReactElement, ReactNode } from 'react';
import type { NeedActor, NeedBadge } from '@agentlab/core/inbox';
import { Hidden, Wraps, AgentMark, GlyphTile, PersonMark } from '@agentlab/ui';
import { AppTile } from '@/shared/components/AppTile';
// One thing in an inbox, as Linear's: who did it with what happened on their corner, the issue's title over one line
// saying what, the time and an unread dot at the end.

type Fill = 'accentFill' | 'okFill' | 'warnFill' | 'badFill' | 'infoFill' | 'tileFill';

const BADGES: Record<Exclude<NeedBadge, ''>, { icon: IconName; fill: Fill; label: string }> = {
  mention: { icon: 'at', fill: 'accentFill', label: 'Mentioned you' },
  comment: { icon: 'reply', fill: 'accentFill', label: 'Commented' },
  assigned: { icon: 'person', fill: 'infoFill', label: 'Assigned' },
  review: { icon: 'eye', fill: 'infoFill', label: 'Review' },
  invite: { icon: 'people', fill: 'infoFill', label: 'Invited' },
  plan: { icon: 'checklist', fill: 'warnFill', label: 'Plan to approve' },
  merge: { icon: 'branch', fill: 'warnFill', label: 'Merge to approve' },
  question: { icon: 'chat', fill: 'warnFill', label: 'Question' },
  start: { icon: 'play', fill: 'warnFill', label: 'Start to approve' },
  failed: { icon: 'alert', fill: 'badFill', label: 'Failed' },
  done: { icon: 'check', fill: 'okFill', label: 'Done' },
  canceled: { icon: 'close', fill: 'tileFill', label: 'Canceled' },
};

const styles = stylex.create({
  face: { position: 'relative', display: 'inline-grid', placeItems: 'center' },
  badge: (fill: string) => ({
    position: 'absolute',
    insetInlineEnd: -5,
    insetBlockEnd: -4,
    display: 'inline-grid',
    placeItems: 'center',
    width: { default: 18, [media.desktop]: 15 },
    height: { default: 18, [media.desktop]: 15 },
    borderRadius: radius.pill,
    backgroundColor: fill,
    color: colors.onAccent,
    fontSize: { default: 12, [media.desktop]: 10 },
    // the row's own surface around it, so it reads as on the corner
    boxShadow: `0 0 0 2px ${colors.panel}`,
  }),
  title: { display: 'inline', fontWeight: 400 },
  unread: { fontWeight: 600 },
  ref: {
    fontFamily: font.mono,
    fontSize: type.subhead,
    color: colors.muted,
    fontWeight: 400,
  },
  end: {
    display: 'inline-grid',
    justifyItems: 'end',
    alignContent: 'center',
    rowGap: space.xs,
    minWidth: 28,
    fontSize: type.footnote,
    color: colors.muted,
  },
  dot: { width: 9, height: 9, borderRadius: radius.pill, backgroundColor: colors.accent },
  noDot: { width: 9, height: 9 },
});

const FILLS: Record<Fill, string> = {
  accentFill: colors.accentFill,
  okFill: colors.okFill,
  warnFill: colors.warnFill,
  badFill: colors.badFill,
  infoFill: colors.infoFill,
  tileFill: colors.tileFill,
};

/** Who did it: a person's picture or initial, an agent's hue, a companion's chat app; else the row's glyph. */
function Face({ actor, icon, tone }: { actor: NeedActor | null; icon: string; tone?: 'warn' | 'bad' | 'info' }) {
  if (!actor) return <GlyphTile icon={icon} tone={tone} />;
  if (actor.kind === 'person') return <PersonMark name={actor.name} src={actor.avatar || undefined} />;
  if (actor.kind === 'companion' && actor.app) return <AppTile app={actor.app} />;
  return <AgentMark name={actor.kind === 'companion' ? actor.name : actor.agent || actor.name} />;
}

/** The actor with what happened on the avatar's corner. */
function BadgedFace({
  actor,
  badge,
  icon,
  tone,
}: {
  actor: NeedActor | null;
  badge: NeedBadge;
  icon: string;
  tone?: 'warn' | 'bad' | 'info';
}) {
  const b = badge ? BADGES[badge] : null;
  return (
    <span {...stylex.props(styles.face)}>
      <Face actor={actor} icon={icon} tone={tone} />
      {b && (
        <span aria-hidden {...stylex.props(styles.badge(FILLS[b.fill]))}>
          <Icon name={b.icon} />
        </span>
      )}
    </span>
  );
}

interface InboxItemProps {
  actor: NeedActor | null;
  badge: NeedBadge;
  /** The glyph a row with no actor leads with, and its tone. */
  icon: string;
  tone?: 'warn' | 'bad' | 'info';
  /** The issue's or PR's identifier before the title. */
  idRef?: string;
  title: string;
  /** One line: what happened. A row whose what needs buttons gives them under it instead. */
  detail: ReactNode;
  /** "5m", "2h": when it happened. */
  time?: string;
  unread?: boolean;
  /** Lets the title and the line wrap: a row whose words say what to do. */
  wrap?: boolean;
  chevron?: boolean;
  render?: ReactElement;
  onClick?: () => void;
  swipe?: { leading?: SwipeAction[]; trailing?: SwipeAction[] };
  accessory?: ReactNode;
  'aria-current'?: ComponentProps<'div'>['aria-current'];
}

/** One inbox row: the actor with a badge, a bold title when unread over a muted line, the time and a blue dot. */
export function InboxItem({
  actor,
  badge,
  icon,
  tone,
  idRef,
  title,
  detail,
  time,
  unread,
  wrap,
  chevron,
  render,
  onClick,
  swipe,
  accessory,
  ...rest
}: InboxItemProps) {
  const end =
    time || unread !== undefined ? (
      <span {...stylex.props(styles.end)}>
        {time && <span>{time}</span>}
        <span aria-hidden {...stylex.props(unread ? styles.dot : styles.noDot)} />
      </span>
    ) : undefined;
  return (
    <Row
      {...rest}
      icon={<BadgedFace actor={actor} badge={badge} icon={icon} tone={tone} />}
      title={
        <>
          {idRef && <span {...stylex.props(styles.ref)}>{idRef}</span>}
          {idRef && ' '}
          <span {...stylex.props(styles.title, unread && styles.unread)}>{title}</span>
          {(badge || unread) && (
            <Hidden>{[badge && BADGES[badge].label, unread && 'unread'].filter(Boolean).join(', ')}</Hidden>
          )}
        </>
      }
      detail={wrap && detail ? <Wraps>{detail}</Wraps> : detail}
      trailing={end}
      chevron={chevron}
      wrap={wrap}
      render={render}
      onClick={onClick}
      accessory={accessory}
      swipe={swipe ? { ...swipe, hover: true } : undefined}
    />
  );
}
