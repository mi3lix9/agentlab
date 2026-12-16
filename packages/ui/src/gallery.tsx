import * as stylex from '@stylexjs/stylex';
import { colors, duration, font, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ReactNode } from 'react';

// The design gallery's specimens (/design): tokens drawn as they are, and a frame to show a part in one state.
// Only the gallery uses these; screens use the parts themselves.

const slide = stylex.keyframes({ from: { transform: 'translateX(0)' }, to: { transform: 'translateX(120px)' } });

const styles = stylex.create({
  grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: space.md },
  swatch: {
    display: 'grid',
    gap: space.xs,
    fontFamily: font.sans,
    fontSize: type.footnote,
    color: colors.muted,
    minWidth: 0,
  },
  chip: { height: 44, borderRadius: radius.sm, boxShadow: `inset 0 0 0 1px ${colors.separator}` },
  fill: (c: string) => ({ backgroundColor: c }),
  name: { color: colors.fg, fontWeight: 600 },
  frame: {
    display: 'grid',
    gap: space.md,
    padding: space.xl,
    borderRadius: radius.md,
    backgroundColor: colors.bg,
    boxShadow: `inset 0 0 0 1px ${colors.separator}`,
    minWidth: 0,
  },
  frameLabel: { fontFamily: font.sans, fontSize: type.footnote, color: colors.muted, fontWeight: 600 },
  states: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.lg },
  typeRow: {
    display: 'grid',
    gridTemplateColumns: '110px minmax(0, 1fr)',
    alignItems: 'baseline',
    gap: space.lg,
    fontFamily: font.sans,
    color: colors.fg,
  },
  typeName: { fontSize: type.footnote, color: colors.muted },
  size: (s: string, w: number) => ({ fontSize: s, fontWeight: w }),
  bar: { height: 12, borderRadius: 3, backgroundColor: colors.accent },
  width: (w: string) => ({ width: w }),
  barRow: {
    display: 'grid',
    gridTemplateColumns: '110px minmax(0, 1fr)',
    alignItems: 'center',
    gap: space.lg,
    fontFamily: font.sans,
    fontSize: type.footnote,
    color: colors.muted,
  },
  corner: { width: 64, height: 44, backgroundColor: colors.panel, boxShadow: `inset 0 0 0 1px ${colors.separator}` },
  round: (r: string) => ({ borderRadius: r }),
  track: { position: 'relative', height: 28, overflow: 'hidden' },
  ball: {
    position: 'absolute',
    top: 4,
    left: 0,
    width: 20,
    height: 20,
    borderRadius: 999,
    backgroundColor: colors.accent,
    animationName: { default: slide, [media.still]: 'none' },
    animationIterationCount: 'infinite',
    animationDirection: 'alternate',
    animationTimingFunction: 'cubic-bezier(0.2, 0.9, 0.3, 1)',
  },
  over: (d: string) => ({ animationDuration: d }),
});

/** The colour roles screens may mean something with: every one a token, none a raw value. */
export const COLOR_ROLES = [
  { name: 'bg', value: colors.bg, use: 'The page behind groups' },
  { name: 'panel', value: colors.panel, use: 'A group, a card' },
  { name: 'raised', value: colors.raised, use: 'A sheet, the palette' },
  { name: 'fg', value: colors.fg, use: 'Text' },
  { name: 'muted', value: colors.muted, use: 'Secondary text' },
  { name: 'faint', value: colors.faint, use: 'Tertiary text, chevrons' },
  { name: 'separator', value: colors.separator, use: 'Hairlines' },
  { name: 'accent', value: colors.accent, use: 'Tappable, the one primary' },
  { name: 'accentSoft', value: colors.accentSoft, use: 'Tinted buttons, chips on' },
  { name: 'ok', value: colors.ok, use: 'Live, done, healthy' },
  { name: 'okSoft', value: colors.okSoft, use: 'Its tint' },
  { name: 'warn', value: colors.warn, use: 'Waits on you' },
  { name: 'warnSoft', value: colors.warnSoft, use: 'Its tint' },
  { name: 'bad', value: colors.bad, use: 'Down, failed, destructive' },
  { name: 'badSoft', value: colors.badSoft, use: 'Its tint' },
  { name: 'info', value: colors.info, use: 'Working, in progress' },
  { name: 'infoSoft', value: colors.infoSoft, use: 'Its tint' },
  { name: 'tileFill', value: colors.tileFill, use: 'A neutral row tile' },
];

export const SwatchGrid = ({ children }: { children: ReactNode }) => (
  <div {...stylex.props(styles.grid)}>{children}</div>
);

/** A colour role: its fill and its name (`value` is the token, so it follows light, dark and contrast). */
export function Swatch({ name, value, use }: { name: string; value: string; use: string }) {
  return (
    <div {...stylex.props(styles.swatch)}>
      <span {...stylex.props(styles.chip, styles.fill(value))} />
      <span {...stylex.props(styles.name)}>{name}</span>
      <span>{use}</span>
    </div>
  );
}

/** One part in its states, side by side, named. */
export function Specimen({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div {...stylex.props(styles.frame)}>
      <span {...stylex.props(styles.frameLabel)}>{label}</span>
      <div {...stylex.props(styles.states)}>{children}</div>
    </div>
  );
}

/** A frame whose content takes the full width (a list, a card). */
export function Wide({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div {...stylex.props(styles.frame)}>
      <span {...stylex.props(styles.frameLabel)}>{label}</span>
      {children}
    </div>
  );
}

const TYPE_SCALE = [
  { name: 'Large title', value: type.largeTitle, weight: 700, use: 'One per screen' },
  { name: 'Title', value: type.title, weight: 600, use: 'Sheet titles, a field you name' },
  { name: 'Section', value: type.section, weight: 700, use: 'Home-style section headers' },
  { name: 'Headline', value: type.headline, weight: 600, use: 'A card or row title' },
  { name: 'Body', value: type.body, weight: 400, use: 'Everything else' },
  { name: 'Subhead', value: type.subhead, weight: 400, use: 'Detail lines, status' },
  { name: 'Group header', value: type.groupHeader, weight: 400, use: 'Above a group, caps' },
  { name: 'Footnote', value: type.footnote, weight: 400, use: 'Under a group, hints' },
];

export function TypeSpecimen() {
  return (
    <div>
      {TYPE_SCALE.map((t) => (
        <div key={t.name} {...stylex.props(styles.typeRow)}>
          <span {...stylex.props(styles.typeName)}>{t.name}</span>
          <span {...stylex.props(styles.size(t.value, t.weight))}>{t.use}</span>
        </div>
      ))}
    </div>
  );
}

const SPACE = [
  { name: 'xs · 4', value: space.xs },
  { name: 'md · 8', value: space.md },
  { name: 'lg · 12', value: space.lg },
  { name: 'xl · 16', value: space.xl },
  { name: 'xxl · 20', value: space.xxl },
  { name: 'xxxl · 24', value: space.xxxl },
  { name: 'huge · 32', value: space.huge },
  { name: 'giant · 44', value: space.giant },
];

export function SpaceSpecimen() {
  return (
    <div>
      {SPACE.map((s) => (
        <div key={s.name} {...stylex.props(styles.barRow)}>
          <span>{s.name}</span>
          <span {...stylex.props(styles.bar, styles.width(s.value))} />
        </div>
      ))}
    </div>
  );
}

const RADII = [
  { name: 'tile · 7', value: radius.tile },
  { name: 'sm · 10', value: radius.sm },
  { name: 'md · 14', value: radius.md },
  { name: 'lg · 20', value: radius.lg },
  { name: 'sheet · 34', value: radius.sheet },
  { name: 'pill', value: radius.pill },
];

export function RadiusSpecimen() {
  return (
    <div {...stylex.props(styles.states)}>
      {RADII.map((r) => (
        <div key={r.name} {...stylex.props(styles.swatch)}>
          <span {...stylex.props(styles.corner, styles.round(r.value))} />
          <span>{r.name}</span>
        </div>
      ))}
    </div>
  );
}

const MOTION = [
  { name: 'quick · 120 ms', value: duration.quick, use: 'Presses, toggles' },
  { name: 'base · 200 ms', value: duration.base, use: 'Fades, page entry' },
  { name: 'slow · 320 ms', value: duration.slow, use: 'A line that changes in place' },
];

export function MotionSpecimen() {
  return (
    <div>
      {MOTION.map((m) => (
        <div key={m.name} {...stylex.props(styles.barRow)}>
          <span>{m.name}</span>
          <span {...stylex.props(styles.track)}>
            <span {...stylex.props(styles.ball, styles.over(m.value))} />
          </span>
        </div>
      ))}
    </div>
  );
}
