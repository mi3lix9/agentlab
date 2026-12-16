import * as stylex from '@stylexjs/stylex';
import { Icon } from 'liquid-glass-ui-sdk';
import { colors, duration, font, radius, size, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { cloneElement } from 'react';
import { link, page } from './targets';

// The few things you do with something, as a row of equal tiles under its title, as Contacts' call / message / mail.
// At most four, never the page's one primary action (that stays in the bar or a card).

const styles = stylex.create({
  row: { display: 'grid', gridAutoFlow: 'column', gridAutoColumns: 'minmax(0, 1fr)', gap: space.md },
  tile: {
    display: 'grid',
    justifyItems: 'center',
    alignContent: 'center',
    gap: space.xs,
    minHeight: `calc(${size.touch} + 20px)`,
    paddingInline: space.sm,
    borderWidth: 0,
    borderRadius: radius.md,
    backgroundColor: colors.panel,
    color: colors.accent,
    fontFamily: font.sans,
    fontSize: type.footnote,
    fontWeight: 500,
    textDecoration: 'none',
    cursor: 'pointer',
    WebkitTapHighlightColor: 'transparent',
    transitionProperty: 'transform, opacity',
    transitionDuration: duration.quick,
    transform: { default: 'none', ':active': 'scale(0.96)' },
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.focus}` },
  },
  off: { color: colors.faint, cursor: 'default', transform: 'none' },
  icon: { width: 22, height: 22 },
  label: { maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
});

interface QuickAction {
  label: string;
  icon: string;
  /** A page of the hub. */
  to?: string;
  /** A link out: another site, or an agent's terminal or files. */
  href?: string;
  onClick?: () => void;
  /** Shown greyed when it can't be done here (no terminal on the host agent). */
  disabled?: boolean;
}

export function QuickActions({ actions, 'aria-label': label }: { actions: QuickAction[]; 'aria-label': string }) {
  return (
    <nav aria-label={label} {...stylex.props(styles.row)}>
      {actions.slice(0, 4).map((a) => {
        const face = (
          <>
            <Icon name={a.icon} {...stylex.props(styles.icon)} />
            <span {...stylex.props(styles.label)}>{a.label}</span>
          </>
        );
        const look = stylex.props(styles.tile, a.disabled && styles.off);
        const target = a.disabled ? null : a.to ? page(a.to) : a.href ? link(a.href) : null;
        if (target) return cloneElement(target, { key: a.label, ...look, children: face });
        return (
          <button key={a.label} type="button" disabled={a.disabled} onClick={a.onClick} {...look}>
            {face}
          </button>
        );
      })}
    </nav>
  );
}
