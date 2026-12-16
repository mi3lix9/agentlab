import * as stylex from '@stylexjs/stylex';
import { colors, font, glass, radius, size, text, type } from 'liquid-glass-ui-sdk/tokens.stylex';

// The hub's colours: the kit's roles (DESIGN.md), filled with the hub's palette. Every value is light-dark(),
// so the document's color-scheme picks one; contrast is checked in ds/theme.test.ts.
// Dark: true black under grouped panels, as iOS; light: iOS's grouped grey. Increase Contrast darkens text and lines.
const CONTRAST = '@media (prefers-contrast: more)';
const hub = stylex.createTheme(colors, {
  bg: 'light-dark(#f2f2f7, #000000)',
  panel: 'light-dark(#ffffff, #1c1c1e)',
  raised: 'light-dark(#ffffff, #2c2c2e)',
  sunk: 'light-dark(#e5e5ea, #0c0c0d)',
  hover: 'light-dark(rgb(0 0 0 / 0.04), rgb(255 255 255 / 0.06))',
  press: 'light-dark(rgb(0 0 0 / 0.08), rgb(255 255 255 / 0.12))',
  fg: 'light-dark(#0b0b0d, #f5f5f7)',
  muted: { default: 'light-dark(#66666c, #9d9da6)', [CONTRAST]: 'light-dark(#3c3c43, #d1d1d6)' },
  faint: { default: 'light-dark(#6e6e74, #96969f)', [CONTRAST]: 'light-dark(#48484a, #c7c7cc)' },
  line: { default: 'light-dark(#d8d8dc, #38383a)', [CONTRAST]: 'light-dark(#8e8e93, #8e8e93)' },
  line2: { default: 'light-dark(#8a8a8f, #6c6c72)', [CONTRAST]: 'light-dark(#3c3c43, #d1d1d6)' },
  accent: 'light-dark(#0a62cf, #4aa3ff)',
  accentFill: 'light-dark(#0a62cf, #0a6cd6)',
  onAccent: '#ffffff',
  accentSoft: 'light-dark(#e6f0fd, #0d2a48)',
  ok: 'light-dark(#17783a, #3ad15a)',
  okSoft: 'light-dark(#e3f5e8, #0f2e17)',
  warn: 'light-dark(#9a5400, #ffb340)',
  warnSoft: 'light-dark(#fcf0dc, #33240a)',
  bad: 'light-dark(#c8291f, #ff6b63)',
  badSoft: 'light-dark(#fde6e4, #3a1513)',
  badFill: 'light-dark(#d1281f, #d93a30)',
  info: 'light-dark(#4b43c4, #a8a6ff)',
  infoSoft: 'light-dark(#ecebfb, #1f1d3d)',
  idleSoft: 'light-dark(#e9e9ee, #2c2c2e)',
  separator: {
    default: 'light-dark(rgb(60 60 67 / 0.24), rgb(84 84 88 / 0.62))',
    [CONTRAST]: 'light-dark(#8e8e93, #8e8e93)',
  },
  focus: 'light-dark(#0a62cf, #4aa3ff)',
});

/** A chat app keeps its own colour on its tile (its identity); every other tile is neutral. */
export const APP_COLORS: Readonly<Record<string, string>> = {
  slack: '#4a154b',
  whatsapp: '#1f9e55',
  telegram: '#2a9bd8',
  discord: '#5865f2',
};

/** Agents' hues: muted, equally light (about oklch 0.6), so they tell apart without competing with the tones. */
export const AGENT_HUES: Readonly<Record<string, string>> = {
  green: '#3f9b6a',
  pink: '#c2577f',
  violet: '#8566c7',
  amber: '#b37e2a',
  sky: '#3f84b8',
  red: '#c25548',
  teal: '#2f958f',
  indigo: '#5d6fc9',
};

/** Puts the hub's colours on <html>, where sheets, menus and toasts render too. */
export function applyHubTheme() {
  const { className } = stylex.props(hub);
  if (className) document.documentElement.classList.add(...className.split(' '));
}

// Embed mode: the hub framed by the T3 desktop is drawn in T3's own look. T3 sends its resolved tokens (core's
// embed-rules) and the bridge sets them as --t3-<name> on <html>; the kit's roles below are built from them, so every
// part follows T3 with no override of its own. Each token has T3's default as its fallback (a frame that sends none).
const t3 = (token: string, fallback: string) => `var(--t3-${token}, ${fallback})`;
const T3 = {
  background: t3('background', 'light-dark(#fcfcfc, #000000)'),
  foreground: t3('foreground', 'light-dark(#18181b, #f5f5f5)'),
  card: t3('card', 'light-dark(#ffffff, #0e0e0e)'),
  popover: t3('popover', 'light-dark(#ffffff, #0e0e0e)'),
  muted: t3('muted', 'light-dark(#fafafa, rgb(255 255 255 / 0.03))'),
  mutedForeground: t3('mutedForeground', 'light-dark(#71717a, #a3a3a3)'),
  accent: t3('accent', 'light-dark(#f4f4f5, rgb(255 255 255 / 0.04))'),
  border: t3('border', 'light-dark(#e4e4e7, rgb(255 255 255 / 0.08))'),
  input: t3('input', 'light-dark(#d4d4d8, rgb(255 255 255 / 0.11))'),
  primary: t3('primary', 'light-dark(#1d4ed8, #2563eb)'),
  primaryForeground: t3('primaryForeground', '#ffffff'),
  ring: t3('ring', 'light-dark(#1d4ed8, #2563eb)'),
  error: t3('error', 'light-dark(#ef4444, #f06a6a)'),
  errorForeground: t3('errorForeground', 'light-dark(#b91c1c, #f87171)'),
  success: t3('success', '#10b981'),
  successForeground: t3('successForeground', 'light-dark(#047857, #34d399)'),
  warning: t3('warning', '#f59e0b'),
  warningForeground: t3('warningForeground', 'light-dark(#b45309, #fbbf24)'),
  info: t3('info', '#3b82f6'),
  infoForeground: t3('infoForeground', 'light-dark(#1d4ed8, #60a5fa)'),
  radius: t3('radius', '0.5rem'),
  controlRadius: t3('controlRadius', '0.5rem'),
  scale: t3('scale', '1'),
};
const mix = (a: string, share: number, b: string) => `color-mix(in srgb, ${a} ${share}%, ${b})`;
// a size in T3's type ramp, following its interface font size
const px = (n: number) => `calc(${n}px * ${T3.scale})`;
// T3's own phone/desktop step is Tailwind's `sm`
const SM = '@media (min-width: 640px)';

const embedColorValues = {
  bg: T3.background,
  panel: mix(T3.card, 40, T3.background),
  raised: `light-dark(${T3.popover}, ${mix(T3.popover, 92, T3.foreground)})`,
  sunk: mix(T3.muted, 100, mix(T3.foreground, 2, 'transparent')),
  hover: T3.accent,
  press: mix(T3.foreground, 8, T3.accent),
  fg: T3.foreground,
  muted: T3.mutedForeground,
  faint: mix(T3.mutedForeground, 80, T3.background),
  line: mix(T3.border, 80, 'transparent'),
  line2: T3.input,
  accent: `light-dark(${T3.primary}, ${T3.infoForeground})`,
  accentFill: T3.primary,
  onAccent: T3.primaryForeground,
  accentSoft: mix(T3.primary, 12, 'transparent'),
  ok: T3.successForeground,
  okSoft: mix(T3.success, 14, 'transparent'),
  warn: T3.warningForeground,
  warnSoft: mix(T3.warning, 14, 'transparent'),
  bad: T3.errorForeground,
  badSoft: mix(T3.error, 12, 'transparent'),
  badFill: T3.error,
  info: T3.infoForeground,
  infoSoft: mix(T3.info, 12, 'transparent'),
  idleSoft: mix(T3.foreground, 6, 'transparent'),
  okFill: mix(T3.success, 78, 'black'),
  warnFill: mix(T3.warning, 70, 'black'),
  infoFill: mix(T3.info, 82, 'black'),
  tileFill: `light-dark(${T3.mutedForeground}, ${mix(T3.mutedForeground, 55, 'black')})`,
  // the hairline between rows of a group, and (a group has no outline of its own) the border around it
  separator: mix(T3.border, 60, 'transparent'),
  scrim: mix(T3.background, 60, 'transparent'),
  shadow: `0 0 0 1px ${mix(T3.border, 80, 'transparent')}`,
  focus: T3.ring,
};
const embedColors = stylex.createTheme(colors, embedColorValues);

// Menus, sheets and the palette: T3's popover, solid (the kit's glass is switched off in embed mode)
const embedGlassValues = {
  tint: T3.popover,
  thick: T3.popover,
  active: T3.accent,
  solid: T3.popover,
  fg: T3.foreground,
  muted: T3.mutedForeground,
  accent: `light-dark(${T3.primary}, ${T3.infoForeground})`,
  bad: T3.errorForeground,
  edge: mix(T3.border, 80, 'transparent'),
  solidEdge: T3.border,
  lip: 'transparent',
  shadow: '0 4px 14px -6px rgb(0 0 0 / 0.25)',
  liftShadow: '0 12px 32px -12px rgb(0 0 0 / 0.35)',
  thumb: `light-dark(${T3.card}, ${mix(T3.foreground, 10, 'transparent')})`,
  thumbShadow: '0 1px 2px rgb(0 0 0 / 0.08)',
  lens: mix(T3.foreground, 6, 'transparent'),
  lensRim: mix(T3.foreground, 16, 'transparent'),
  track: mix(T3.foreground, 6, 'transparent'),
  highlight: mix(T3.foreground, 6, 'transparent'),
  separator: mix(T3.border, 60, 'transparent'),
  blur: '0px',
  thickBlur: '0px',
  saturate: '1',
};
const embedGlass = stylex.createTheme(glass, embedGlassValues);

// T3's radius scale: its base for a part, the control radius for a field or button, steps of 4px above
const embedRadiusValues = {
  tile: `calc(${T3.radius} - 2px)`,
  xs: `calc(${T3.radius} - 2px)`,
  sm: T3.controlRadius,
  md: `calc(${T3.radius} + 4px)`,
  lg: `calc(${T3.radius} + 8px)`,
  menu: `calc(${T3.radius} + 4px)`,
  sheet: `calc(${T3.radius} + 8px)`,
  pill: '999px',
};
const embedRadius = stylex.createTheme(radius, embedRadiusValues);

// T3 sets rows in 14px (13 for what a row explains, 12 for a footnote) from its `sm` width up and on a phone
const embedTypeValues = {
  largeTitle: px(24),
  title: px(20),
  section: px(16),
  headline: px(14),
  body: px(14),
  subhead: px(13),
  groupHeader: px(16),
  footnote: px(12),
};
const embedType = stylex.createTheme(type, embedTypeValues);
const embedTextValues = {
  caption: px(11),
  footnote: px(12),
  subhead: px(13),
  body: px(14),
  title3: px(16),
  title2: px(18),
  title1: px(20),
  large: px(24),
};
const embedText = stylex.createTheme(text, embedTextValues);

// T3's density: a phone's targets a little roomier than its desktop rows, the step at T3's own `sm`
const embedSizeValues = {
  touch: { default: px(40), [SM]: px(32) },
  row: { default: px(44), [SM]: px(36) },
  rowTwo: { default: px(60), [SM]: px(52) },
  tile: { default: px(28), [SM]: px(24) },
  avatar: { default: px(34), [SM]: px(30) },
  inset: { default: px(54), [SM]: px(48) },
};
const embedSize = stylex.createTheme(size, embedSizeValues);

const embedFontValues = {
  sans: t3('fontSans', '-apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif'),
  display: t3('fontSans', '-apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif'),
  mono: t3('fontMono', '"SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace'),
};
const embedFont = stylex.createTheme(font, embedFontValues);

/** Puts T3's look over the hub's on <html>, after the hub's own (embed mode only). */
export function applyEmbedTheme() {
  for (const theme of [embedColors, embedGlass, embedRadius, embedType, embedText, embedSize, embedFont]) {
    const { className } = stylex.props(theme);
    if (className) document.documentElement.classList.add(...className.split(' '));
  }
}

/** Safari's bars take the page's colour: the grouped background. */
export function paintBars() {
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'))
    meta.content = meta.media.includes('dark') ? '#000000' : '#f2f2f7';
}

/** The sign-in providers' and connectors' marks keep their brand colours. */
export const BRAND_COLORS: Readonly<Record<string, string>> = {
  claude: '#d97757',
  sentry: '#7553ff',
  posthog: '#f9bd2b',
  linear: '#5e6ad2',
};
