import * as stylex from '@stylexjs/stylex';
import { Button, Icon } from 'liquid-glass-ui-sdk';
import { colors, duration, font, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { AgentMark } from '@agentlab/ui';

// The host agent above the people's agents: root on the machine, so it is a card of its own, never one of their rows.

const styles = stylex.create({
  card: {
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(0, 1fr)', [media.desktop]: 'minmax(0, 1fr) auto' },
    alignItems: 'center',
    gap: space.lg,
    padding: space.xl,
    borderRadius: radius.md,
    backgroundColor: colors.panel,
    color: colors.fg,
    fontFamily: font.sans,
    minWidth: 0,
  },
  open: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: space.lg,
    minWidth: 0,
    color: 'inherit',
    textDecoration: 'none',
    borderRadius: radius.sm,
    WebkitTapHighlightColor: 'transparent',
    transitionProperty: 'opacity',
    transitionDuration: duration.quick,
    opacity: { default: 1, ':active': 0.7 },
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.focus}` },
  },
  body: { display: 'grid', gap: 2, minWidth: 0 },
  title: {
    fontSize: type.title,
    fontWeight: 700,
    lineHeight: 1.2,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  detail: { fontSize: type.subhead, color: colors.muted, overflowWrap: 'anywhere' },
  status: { marginTop: space.xs, fontSize: type.subhead },
  chevron: { color: colors.faint, display: { default: 'block', [media.desktop]: 'none' } },
  // a full-width button under it on a phone, beside it on a desktop
  action: { display: 'grid' },
});

/** The host agent's card: its mark, what it is, whether it is up, the page it opens and the chat, its one action. */
export function HostCard({
  title,
  detail,
  status,
  to,
  onChat,
}: {
  title: string;
  detail: string;
  status?: ReactNode;
  to: string;
  /** Opens its chat; no Chat button without it. */
  onChat?: () => void;
}) {
  return (
    <section aria-label={title} {...stylex.props(styles.card)}>
      <Link to={to} {...stylex.props(styles.open)}>
        <AgentMark name={title} host size="large" />
        <span {...stylex.props(styles.body)}>
          <span {...stylex.props(styles.title)}>{title}</span>
          <span {...stylex.props(styles.detail)}>{detail}</span>
          {status && <span {...stylex.props(styles.status)}>{status}</span>}
        </span>
        <Icon name="forward" {...stylex.props(styles.chevron)} />
      </Link>
      {onChat && (
        <span {...stylex.props(styles.action)}>
          <Button variant="filled" onClick={onChat}>
            <Icon name="chat" />
            Chat
          </Button>
        </span>
      )}
    </section>
  );
}
