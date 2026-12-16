import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { colors, font, media, radius, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';

// Layout and text for screens: screens never style anything themselves (DESIGN.md), they compose these.

const styles = stylex.create({
  stack: { display: 'grid', alignContent: 'start', minWidth: 0 },
  // between groups: 26 on a phone (iOS's grouped spacing), 32 on a desktop
  stackGroup: { gap: { default: 26, [media.desktop]: space.huge } },
  stackSection: { gap: space.lg },
  stackTight: { gap: space.md },
  stackNone: { gap: 0 },
  inline: { display: 'flex', alignItems: 'center', minWidth: 0 },
  wrap: { flexWrap: 'wrap' },
  between: { justifyContent: 'space-between' },
  end: { justifyContent: 'flex-end' },
  center: { justifyContent: 'center' },
  gapSm: { gap: space.sm },
  gapMd: { gap: space.md },
  gapLg: { gap: space.lg },
  grow: { flexGrow: 1, minWidth: 0 },
  // the text roles (DESIGN.md's type scale)
  text: { margin: 0, fontFamily: font.sans, minWidth: 0 },
  title: { fontSize: type.title, lineHeight: 1.27, fontWeight: 700, letterSpacing: '-0.01em' },
  section: { fontSize: type.section, lineHeight: 1.25, fontWeight: 700, letterSpacing: '-0.005em' },
  headline: { fontSize: type.headline, lineHeight: 1.3, fontWeight: 600 },
  body: { fontSize: type.body, lineHeight: 1.35 },
  subhead: { fontSize: type.subhead, lineHeight: 1.33 },
  footnote: { fontSize: type.footnote, lineHeight: 1.38 },
  fg: { color: colors.fg },
  muted: { color: colors.muted },
  accent: { color: colors.accent },
  ok: { color: colors.ok },
  warn: { color: colors.warn },
  bad: { color: colors.bad },
  info: { color: colors.info },
  clamp: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  pretty: { textWrap: 'pretty' },
  tabular: { fontVariantNumeric: 'tabular-nums' },
  // IDs and code only (ENG-4, /scout)
  mono: { fontFamily: font.mono, fontSize: '0.88em', letterSpacing: '-0.01em' },
  kbd: {
    display: 'inline-grid',
    placeItems: 'center',
    minWidth: 18,
    height: 18,
    paddingInline: 4,
    borderRadius: radius.xs,
    backgroundColor: colors.idleSoft,
    color: colors.muted,
    fontFamily: font.sans,
    fontSize: 11,
    fontWeight: 600,
  },
  // the home-style section header: a 20/700 title, a quiet count, "See all" at the end
  head: { display: 'flex', alignItems: 'baseline', gap: space.md, paddingInline: space.xs, minWidth: 0 },
  count: { color: colors.muted, fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
  seeAll: {
    marginInlineStart: 'auto',
    color: colors.accent,
    fontSize: type.body,
    textDecoration: 'none',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.focus}` },
    borderRadius: radius.xs,
  },
  // a long value cut in its middle: the start gives way, the end stays; a click selects it whole
  long: { display: 'flex', minWidth: 0, userSelect: 'all', cursor: 'text' },
  longStart: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  longEnd: { flexShrink: 0, whiteSpace: 'pre' },
  // a word longer than the line (an error's name, a path) breaks rather than being cut
  wraps: { whiteSpace: 'normal', overflowWrap: 'anywhere' },
  code: {
    display: 'block',
    marginBlockStart: space.xs,
    padding: space.md,
    borderRadius: radius.sm,
    backgroundColor: colors.idleSoft,
    color: colors.fg,
    fontFamily: font.mono,
    fontSize: type.footnote,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  // side by side on a desktop; on a phone its parts stand in the column it sits in
  split: {
    display: { default: 'contents', [media.desktop]: 'grid' },
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    alignItems: 'center',
    gap: space.xxl,
    minWidth: 0,
  },
  tiles: {
    display: { default: 'contents', [media.desktop]: 'grid' },
    gridTemplateColumns: 'repeat(auto-fill, minmax(440px, 1fr))',
    gap: space.lg,
    minWidth: 0,
  },
  // groups keep the screen's spacing between them, each as tall as its own rows
  tileGroups: { rowGap: space.huge, columnGap: space.xxxl, alignItems: 'start' },
  hidden: {
    position: 'absolute',
    width: 1,
    height: 1,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  },
  danger: { color: colors.bad },
});

/** A row's title in red where the row ends or removes something, kept at the row's start like its siblings (the kit's
 * `destructive` row centres it). */
export function Danger({ children }: { children: ReactNode }) {
  return <span {...stylex.props(styles.danger)}>{children}</span>;
}

type Gap = 'group' | 'section' | 'tight' | 'none';

/** Things one under another: `group` between groups of rows, `section` inside one, `tight` for lines of a card. */
export function Stack({ gap = 'group', label, children }: { gap?: Gap; label?: string; children: ReactNode }) {
  const gaps = {
    group: styles.stackGroup,
    section: styles.stackSection,
    tight: styles.stackTight,
    none: styles.stackNone,
  };
  return (
    <div aria-label={label} role={label ? 'group' : undefined} {...stylex.props(styles.stack, gaps[gap])}>
      {children}
    </div>
  );
}

/** Things side by side, centred on a line. */
export function Inline({
  gap = 'md',
  wrap,
  justify,
  grow,
  children,
}: {
  gap?: 'sm' | 'md' | 'lg';
  wrap?: boolean;
  justify?: 'between' | 'end' | 'center';
  grow?: boolean;
  children: ReactNode;
}) {
  const gaps = { sm: styles.gapSm, md: styles.gapMd, lg: styles.gapLg };
  return (
    <div
      {...stylex.props(styles.inline, gaps[gap], wrap && styles.wrap, justify && styles[justify], grow && styles.grow)}
    >
      {children}
    </div>
  );
}

type TextStyle = 'title' | 'section' | 'headline' | 'body' | 'subhead' | 'footnote';
type TextTone = 'fg' | 'muted' | 'accent' | 'ok' | 'warn' | 'bad' | 'info';

/** A run of text in one of the type scale's styles. One line (`clamp`) or wrapping prettily. */
export function Text({
  as: Tag = 'p',
  variant = 'body',
  tone = 'fg',
  clamp,
  tabular,
  id,
  children,
}: {
  as?: 'p' | 'span' | 'h2' | 'h3' | 'div';
  variant?: TextStyle;
  tone?: TextTone;
  clamp?: boolean;
  tabular?: boolean;
  id?: string;
  children: ReactNode;
}) {
  return (
    <Tag
      id={id}
      {...stylex.props(
        styles.text,
        styles[variant],
        styles[tone],
        clamp ? styles.clamp : styles.pretty,
        tabular && styles.tabular,
      )}
    >
      {children}
    </Tag>
  );
}

/** An identifier or code: ENG-4, /scout, a container name. Never for times or counts. */
export const Mono = ({ children }: { children: ReactNode }) => <span {...stylex.props(styles.mono)}>{children}</span>;

/** A row's detail that wraps instead of being cut, for a line that must be read whole. */
export const Wraps = ({ children }: { children: ReactNode }) => <span {...stylex.props(styles.wraps)}>{children}</span>;

/** Code shown whole, as written (a tool call's arguments): its own block in a row's detail, wrapped, never cut. */
export const CodeText = ({ text }: { text: string }) => <code {...stylex.props(styles.code)}>{text}</code>;

/** A long identifier shown whole on purpose (a link, a key): one line cut in its middle, selected whole on a click,
 * so it can be copied by hand where the clipboard is refused. */
export function LongValue({ value }: { value: string }) {
  const end = Math.min(14, Math.floor(value.length / 3));
  return (
    <span title={value} {...stylex.props(styles.mono, styles.long)}>
      <span {...stylex.props(styles.longStart)}>{value.slice(0, value.length - end)}</span>
      <span {...stylex.props(styles.longEnd)}>{value.slice(value.length - end)}</span>
    </span>
  );
}

/** `start` beside the rest on a desktop (a code beside its steps); one under the other on a phone. */
export function Split({ start, children }: { start: ReactNode; children: ReactNode }) {
  return (
    <div {...stylex.props(styles.split)}>
      {start}
      <div {...stylex.props(styles.stack, styles.stackGroup)}>{children}</div>
    </div>
  );
}

/** Cards (or `groups` of rows) side by side as the window allows on a desktop; on a phone they stand in the column
 * they sit in. */
export function Tiles({ groups, children }: { groups?: boolean; children: ReactNode }) {
  return <div {...stylex.props(styles.tiles, groups && styles.tileGroups)}>{children}</div>;
}

/** A key, in a desktop's shortcut hint. */
export const Kbd = ({ children }: { children: ReactNode }) => <kbd {...stylex.props(styles.kbd)}>{children}</kbd>;

/** Read by screen readers, not shown. */
export const Hidden = ({ children }: { children: ReactNode }) => (
  <span {...stylex.props(styles.hidden)}>{children}</span>
);

/** A home-style section header: its title, how many, and "See all" when there is more than shown. */
export function SectionHeader({ title, count, to, id }: { title: string; count?: number; to?: string; id?: string }) {
  return (
    <div {...stylex.props(styles.head)}>
      <h2 id={id} {...stylex.props(styles.text, styles.section)}>
        {title}
      </h2>
      {count !== undefined && count > 0 && (
        <span {...stylex.props(styles.text, styles.section, styles.count)}>{count}</span>
      )}
      {to && (
        <Link to={to} {...stylex.props(styles.seeAll)}>
          See all
        </Link>
      )}
    </div>
  );
}
