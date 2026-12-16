import * as stylex from '@stylexjs/stylex';
import { useKeyboardUp } from 'liquid-glass-ui-sdk';
import { colors, layer, media, space } from 'liquid-glass-ui-sdk/tokens.stylex';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

// A phone's composer pinned to the foot of the screen, as Linear's and Messages' are: in the tab bar's place while
// reading, riding on the keyboard while typing, its formatting keys under it then. Placed the kit's KeyboardToolbar's
// way, where the visible viewport ends.

const styles = stylex.create({
  dock: {
    position: 'fixed',
    zIndex: layer.bar,
    left: 0,
    right: 0,
    bottom: 0,
    display: { default: 'grid', [media.desktop]: 'none' },
    gap: space.xs,
    paddingTop: space.md,
    paddingBottom: `max(${space.md}, env(safe-area-inset-bottom))`,
    paddingInline: space.lg,
    backgroundColor: colors.bg,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
  },
  // on the keyboard: no room kept for the home indicator, which it covers
  up: { paddingBottom: space.xs },
  line: { display: 'flex', alignItems: 'flex-end', gap: space.md, minWidth: 0 },
  field: { flexGrow: 1, minWidth: 0 },
  trailing: { display: 'flex', alignItems: 'center', flexShrink: 0, minHeight: 44 },
});

/** The phone's pinned composer: `children` (an Editor) with `trailing` (the send circle) beside it, and `tools` (its
 * formatting keys) under them while it is written in. On a desktop it is not shown: the screen keeps its editor where
 * it stands. Name it with `label`. */
export function PinnedComposer({
  label,
  children,
  trailing,
  tools,
}: {
  label: string;
  children: ReactNode;
  trailing?: ReactNode;
  tools?: ReactNode;
}) {
  const dock = useRef<HTMLElement>(null);
  const up = useKeyboardUp();
  useLayoutEffect(() => {
    const el = dock.current;
    if (!el) return;
    const v = typeof visualViewport === 'object' ? visualViewport : null;
    let frame = 0;
    // on the keyboard: as far up from the layout viewport's foot as the visible one ends above it
    const place = () => {
      frame = 0;
      if (!up || !v) {
        el.style.bottom = '';
        return;
      }
      const below = document.documentElement.clientHeight - (v.offsetTop + v.height);
      el.style.bottom = `${Math.max(0, below)}px`;
    };
    const ask = () => {
      if (!frame) frame = requestAnimationFrame(place);
    };
    place();
    v?.addEventListener('resize', ask);
    v?.addEventListener('scroll', ask);
    addEventListener('resize', ask);
    return () => {
      cancelAnimationFrame(frame);
      v?.removeEventListener('resize', ask);
      v?.removeEventListener('scroll', ask);
      removeEventListener('resize', ask);
    };
  }, [up]);
  // on the body: a transformed page would move a fixed box with it
  return createPortal(
    <section ref={dock} aria-label={label} data-pinned-composer {...stylex.props(styles.dock, up && styles.up)}>
      <div {...stylex.props(styles.line)}>
        <div {...stylex.props(styles.field)}>{children}</div>
        {trailing && <div {...stylex.props(styles.trailing)}>{trailing}</div>}
      </div>
      {tools}
    </section>,
    document.body,
  );
}
