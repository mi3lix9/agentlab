// What the hub, its web app and the frontend server agree on for the T3 desktop's custom frontend (no Zod, so the web
// app imports it).

// The origin the desktop app serves a custom frontend under; the only parent the hub is framed by (in embed mode).
export const T3_APP_ORIGIN = 't3code://app';
// `?embed=t3` on any hub page hides the hub's own chrome (the T3 fork frames the page in its own).
export const EMBED_PARAM = 'embed';
export const EMBED_VALUE = 't3';
// Where the T3 fork asks the hub, cross-origin and read-only.
export const T3_THREAD_PATH = '/api/t3/thread';
export const BUILD_STATES = ['off', 'none', 'building', 'ready', 'failed'] as const;

// The look T3 sends a framed hub with its theme message: its resolved tokens by name (the hub paints itself with them
// in embed mode), each a CSS value the frame checks before it uses it. `scale` is T3's interface font size over 16.
export const T3_COLOR_TOKENS = [
  'background',
  'foreground',
  'card',
  'popover',
  'muted',
  'mutedForeground',
  'accent',
  'border',
  'input',
  'primary',
  'primaryForeground',
  'ring',
  'error',
  'errorForeground',
  'success',
  'successForeground',
  'warning',
  'warningForeground',
  'info',
  'infoForeground',
] as const;
export const T3_LENGTH_TOKENS = ['radius', 'controlRadius', 'topbar', 'gutter'] as const;
export const T3_FONT_TOKENS = ['fontSans', 'fontMono'] as const;
export const T3_TOKENS = [...T3_COLOR_TOKENS, ...T3_LENGTH_TOKENS, ...T3_FONT_TOKENS, 'scale'] as const;
export type T3Token = (typeof T3_TOKENS)[number];
export type T3Tokens = Partial<Record<T3Token, string>>;

const COLOR =
  /^(?:#[\da-f]{3,8}|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([\da-z\s.,%/+-]{1,100}\)|transparent)$/i;
const LENGTH = /^\d{1,3}(?:\.\d{1,3})?px$/;
const FONT = /^[\w\s,"'.-]{1,300}$/;

const isIn = <T extends string>(list: readonly T[], name: string): name is T =>
  (list as readonly string[]).includes(name);

/** The token's value if it is one the frame may use: a colour, a length in px, a font list or the scale. */
export function t3TokenValue(name: string, value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (isIn(T3_COLOR_TOKENS, name)) return COLOR.test(value) ? value : null;
  if (isIn(T3_LENGTH_TOKENS, name)) return LENGTH.test(value) ? value : null;
  if (isIn(T3_FONT_TOKENS, name)) return FONT.test(value) ? value : null;
  if (name === 'scale') {
    const n = Number(value);
    return /^\d(?:\.\d{1,3})?$/.test(value) && n >= 0.5 && n <= 2 ? value : null;
  }
  return null;
}

/** The tokens of a message that pass, by name; anything else is left out. */
export function t3Tokens(value: unknown): T3Tokens {
  const out: T3Tokens = {};
  if (typeof value !== 'object' || value === null) return out;
  for (const name of T3_TOKENS) {
    const v = t3TokenValue(name, (value as Record<string, unknown>)[name]);
    if (v !== null) out[name] = v;
  }
  return out;
}
