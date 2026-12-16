import * as stylex from '@stylexjs/stylex';
import { Icon } from 'liquid-glass-ui-sdk';
import { colors, duration, font, media, size, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';

// An account's usage limits as thin bars under its row in a Group: on one line each window's name and how much of it
// is used, and when it resets at the end, never wrapping; the fill turns amber, then red, near the limit. The row
// above it is `last`, so no hairline splits them.

const styles = stylex.create({
  item: {
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(0, 1fr)', [media.desktop]: 'repeat(2, minmax(0, 1fr))' },
    columnGap: space.xxxl,
    rowGap: space.md,
    paddingTop: 0,
    paddingBottom: space.lg,
    paddingInlineStart: size.inset,
    paddingInlineEnd: space.xl,
    minWidth: 0,
    fontFamily: font.sans,
    // the hairline to the next row, starting where the text does, as a row's
    '::after': {
      content: '""',
      position: 'absolute',
      bottom: 0,
      right: 0,
      left: size.inset,
      height: 1,
      backgroundColor: colors.separator,
      transform: 'scaleY(0.5)',
      transformOrigin: '0 100%',
      display: { default: 'block', ':is(li:last-child)': 'none' },
    },
  },
  window: { display: 'grid', gap: 5, minWidth: 0 },
  line: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space.sm,
    minWidth: 0,
    fontSize: type.footnote,
    lineHeight: 1.3,
    whiteSpace: 'nowrap',
  },
  name: { flexShrink: 0, color: colors.fg, fontWeight: 500 },
  pct: { flexShrink: 0, color: colors.muted, fontVariantNumeric: 'tabular-nums' },
  resets: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
    marginInlineStart: 'auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    color: colors.faint,
    fontVariantNumeric: 'tabular-nums',
  },
  icon: { flexShrink: 0, alignSelf: 'center' },
  track: { position: 'relative', height: 4, borderRadius: 999, backgroundColor: colors.idleSoft, overflow: 'hidden' },
  fill: {
    position: 'absolute',
    insetBlock: 0,
    insetInlineStart: 0,
    borderRadius: 999,
    transitionProperty: 'width',
    transitionDuration: { default: duration.base, [media.still]: '0s' },
  },
  width: (pct: number) => ({ width: `${pct}%` }),
  ok: { backgroundColor: colors.ok },
  warn: { backgroundColor: colors.warn },
  bad: { backgroundColor: colors.bad },
  warnText: { color: colors.warn, fontWeight: 600 },
  badText: { color: colors.bad, fontWeight: 600 },
});

export interface UsageWindow {
  label: string;
  /** 0-100 */
  used: number;
  /** How long until it resets ("2 h 5 min"), or '' when unknown: drawn after a reset mark, read as "resets in …" */
  resets: string;
  /** The fill's colour when the caller has its own levels (otherwise amber from 75%, red from 90%) */
  tone?: 'ok' | 'warn' | 'bad';
}

export function UsageBars({ windows }: { windows: UsageWindow[] }) {
  return (
    <li {...stylex.props(styles.item)}>
      {windows.map((w) => {
        const pct = Math.min(100, Math.max(0, Math.round(w.used)));
        const tone = w.tone ?? (pct >= 90 ? 'bad' : pct >= 75 ? 'warn' : 'ok');
        const high = tone === 'ok' ? null : tone;
        return (
          <div
            key={w.label}
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a <meter> holds no children, and this one carries its name and reset
            role="meter"
            aria-label={`${w.label} used`}
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuetext={[`${pct}%`, w.resets && `resets in ${w.resets}`].filter(Boolean).join(', ')}
            {...stylex.props(styles.window)}
          >
            <span aria-hidden {...stylex.props(styles.line)}>
              <span {...stylex.props(styles.name)}>{w.label}</span>
              <span {...stylex.props(styles.pct, high === 'bad' && styles.badText, high === 'warn' && styles.warnText)}>
                {`${pct}%`}
              </span>
              {w.resets && (
                <span {...stylex.props(styles.resets)}>
                  <Icon name="restart" size={11} {...stylex.props(styles.icon)} />
                  {w.resets}
                </span>
              )}
            </span>
            <span {...stylex.props(styles.track)}>
              <span {...stylex.props(styles.fill, styles.width(pct), high ? styles[high] : styles.ok)} />
            </span>
          </div>
        );
      })}
    </li>
  );
}
