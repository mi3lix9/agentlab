// How agentctl update looks in a terminal (steps.ts draws it, spinner.ts draws the running line): a title, a line per
// step with its result on the right, a progress bar on the running one, a summary panel, and what to do next. Pure
// functions of a Style and a width, so tests render frames to strings. Plain ANSI, no library: it runs as root.
import { bytesText } from '@agentlab/core/size-rules';

export interface Style {
  color: boolean; // NO_COLOR, TERM=dumb: none
  truecolor: boolean; // 24-bit colors and a tinted panel; else the 16 basic ones
  light: boolean; // a light terminal background (COLORFGBG)
}

export const PLAIN: Style = { color: false, truecolor: false, light: false };
export const MIN_WIDTH = 60;
export const MAX_WIDTH = 80;
export const LABEL = 20;
export const FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const ESC = '\u001B[';

export function styleFor(env: Record<string, string | undefined> = process.env): Style {
  const forced = env['FORCE_COLOR'];
  const color = forced !== undefined ? forced !== '0' : !env['NO_COLOR'] && env['TERM'] !== 'dumb';
  const truecolor = color && ['truecolor', '24bit'].includes((env['COLORTERM'] ?? '').toLowerCase());
  const bg = Number((env['COLORFGBG'] ?? '').split(';').at(-1));
  return { color, truecolor, light: bg === 7 || bg === 15 };
}

// The width lines are laid out to: the terminal's, kept between 60 and 80 columns.
export function width(columns: number | undefined): number {
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, columns || MAX_WIDTH));
}

type Role = 'prompt' | 'title' | 'ok' | 'okBold' | 'bad' | 'badBold' | 'warn' | 'warnBold' | 'label' | 'dim' | 'track';

// [24-bit on dark, 24-bit on light, basic]
const COLORS: Record<Role, [string, string, string]> = {
  prompt: ['38;2;94;211;141', '38;2;22;128;61', '32'],
  title: ['1', '1', '1'],
  ok: ['38;2;94;211;141', '38;2;22;128;61', '32'],
  okBold: ['1;38;2;126;226;160', '1;38;2;22;128;61', '1;32'],
  bad: ['38;2;255;107;107', '38;2;200;40;40', '31'],
  badBold: ['1;38;2;255;120;120', '1;38;2;190;30;30', '1;31'],
  warn: ['38;2;242;184;75', '38;2;170;110;0', '33'],
  warnBold: ['1;38;2;242;184;75', '1;38;2;160;100;0', '1;33'],
  label: ['38;2;170;177;189', '38;2;85;92;104', '39'],
  dim: ['38;2;120;127;139', '38;2;120;127;139', '2'],
  track: ['38;2;58;64;73', '38;2;210;214;220', '90'],
};

export type Tone = 'ok' | 'bad' | 'warn';

// Panel [border, background] per tone; the background only with 24-bit colors.
const PANELS: Record<Tone, [[string, string], [string, string], string]> = {
  ok: [['38;2;61;122;86', '48;2;18;40;28'], ['38;2;120;190;145', '48;2;232;246;236'], '32'],
  bad: [['38;2;150;62;62', '48;2;32;16;18'], ['38;2;220;130;130', '48;2;252;236;236'], '31'],
  warn: [['38;2;150;112;40', '48;2;38;30;14'], ['38;2;210;170;90', '48;2;252;244;226'], '33'],
};

function code(s: Style, codes: [string, string, string]): string {
  if (!s.color) return '';
  return codes[s.truecolor ? (s.light ? 1 : 0) : 2];
}

export function paint(s: Style, role: Role, text: string): string {
  const c = code(s, COLORS[role]);
  return c && text ? `${ESC}${c}m${text}${ESC}0m` : text;
}

export const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g');
const graphemes = new Intl.Segmenter();

// What a terminal draws one cell each for (the glyphs used here are all narrow).
export function chars(text: string): string[] {
  return Array.from(graphemes.segment(text), (s) => s.segment);
}

// Columns a string takes: escapes take none.
export function visible(text: string): number {
  return chars(text.replace(ANSI, '')).length;
}

// Cut plain text to n columns, an ellipsis marking the cut.
export function cut(text: string, n: number): string {
  const all = chars(text);
  if (all.length <= n) return text;
  return n <= 0 ? '' : `${all.slice(0, n - 1).join('')}…`;
}

// Plain text in lines of at most n columns, broken at spaces where it can.
export function wrap(text: string, n: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let rest = chars(para.trimEnd());
    if (!rest.length) {
      out.push('');
      continue;
    }
    while (rest.length > n) {
      const at = rest.slice(0, n + 1).lastIndexOf(' ');
      const take = at > n / 3 ? at : n;
      out.push(rest.slice(0, take).join('').trimEnd());
      rest = chars(rest.slice(take).join('').trimStart());
    }
    out.push(rest.join(''));
  }
  return out;
}

export function title(s: Style, command: string): string {
  return `${paint(s, 'prompt', '$')} ${paint(s, 'title', command)}`;
}

const MARKS: Record<Tone, [string, Role, Role]> = {
  ok: ['✓', 'ok', 'okBold'],
  bad: ['✗', 'bad', 'badBold'],
  warn: ['!', 'warn', 'warnBold'],
};

// `✓ label ...... result · took`: the result and how long the step took on the right edge, the result cut to fit.
export function stepLine(s: Style, w: number, tone: Tone, label: string, result: string, took = ''): string {
  const [mark, markRole, resultRole] = MARKS[tone];
  const name = cut(label, LABEL);
  const time = took ? ` · ${took}` : '';
  const room = w - 2 - Math.max(visible(name), LABEL) - 2 - time.length;
  const right = cut(result, room);
  const gap = w - 2 - visible(name) - visible(right) - time.length;
  return `${paint(s, markRole, mark)} ${paint(s, 'label', name)}${' '.repeat(gap)}${paint(s, resultRole, right)}${paint(s, 'dim', time)}`;
}

// The amber line under a step: what it warns about, wrapped under its `!`.
export function warnLines(s: Style, w: number, text: string): string[] {
  return wrap(text, w - 4).map((l, i) => `  ${i ? ' ' : paint(s, 'warn', '!')} ${paint(s, 'warn', l)}`);
}

export interface Progress {
  done: number;
  total: number;
  item?: string; // what it is on now: the image it builds, the stack it deploys
  bytes?: boolean; // done and total are bytes
}

export function elapsed(seconds: number): string {
  const s = Math.floor(seconds);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

// "59/90 MB", the unit once when both share it; else "980 MB/1.20 GB".
export function sizes(done: number, total: number): string {
  const [d, t] = [bytesText(done), bytesText(total)];
  const [dn, du] = d.split(' ');
  return du === t.split(' ')[1] ? `${dn}/${t}` : `${d}/${t}`;
}

export function bar(s: Style, n: number, ratio: number): string {
  const r = Math.min(1, Math.max(0, ratio));
  const full = Math.floor(r * n);
  const half = r * n - full >= 0.5 && full < n;
  const rest = n - full - (half ? 1 : 0);
  return `${paint(s, 'ok', `${'━'.repeat(full)}${half ? '╸' : ''}`)}${paint(s, 'track', '─'.repeat(rest))}`;
}

const SHOW_ELAPSED_S = 3;
const META = 24; // room on the right of a running step for its count, item and time

// The running step: spinner, label, a bar when it counts something, and on the right what it is on and for how long.
export function activeLine(s: Style, w: number, frame: number, label: string, seconds: number, p?: Progress): string {
  const spin = paint(s, 'ok', FRAMES[frame % FRAMES.length] ?? '');
  const name = cut(label, LABEL);
  const time = seconds >= SHOW_ELAPSED_S ? elapsed(seconds) : '';
  const left = `${spin} ${paint(s, 'label', name.padEnd(LABEL))} `;
  if (!p || p.total <= 0) {
    const right = cut([p?.item ?? '', time].filter(Boolean).join(' · '), w - visible(left));
    return `${left}${' '.repeat(Math.max(0, w - visible(left) - visible(right)))}${paint(s, 'dim', right)}`;
  }
  const count = p.bytes ? sizes(p.done, p.total) : `${p.done}/${p.total}`;
  const barWidth = Math.max(6, w - visible(left) - META - 1);
  const room = w - visible(left) - barWidth - 1;
  const tail = [p.item ?? '', time].filter(Boolean).join(' · ');
  const meta = cut(tail ? `${count} ${tail}` : count, room);
  const shownCount = meta.slice(0, count.length);
  const right = `${paint(s, 'okBold', shownCount)}${paint(s, 'dim', meta.slice(count.length))}`;
  const gap = Math.max(1, w - visible(left) - barWidth - visible(meta));
  return `${left}${bar(s, barWidth, p.done / p.total)}${' '.repeat(gap)}${right}`;
}

export interface PanelLine {
  text: string; // plain text: the panel paints it
  role?: Role;
  center?: boolean;
  label?: string; // a dim name before the text, its continuation lines indented under the text
}

const PANEL_LABEL = 7;

// A rounded box the width of the steps, its border in the tone and, with 24-bit colors, a tinted background; a title
// set in its top border.
export function panel(s: Style, w: number, tone: Tone, lines: PanelLine[], heading = ''): string[] {
  const [dark, light, basic] = PANELS[tone];
  const [border, bg] = !s.color ? ['', ''] : s.truecolor ? (s.light ? light : dark) : [basic, ''];
  const inner = w - 4;
  const edge = (t: string): string => (border ? `${ESC}${border}m${t}${ESC}0m` : t);
  const fill = (t: string): string => {
    if (!bg) return t;
    return `${ESC}${bg}m${t.replaceAll(`${ESC}0m`, `${ESC}0;${bg}m`)}${ESC}0m`;
  };
  const head = heading ? ` ${cut(heading, inner - 2)} ` : '';
  const top = heading
    ? `${edge('╭─')}${paint(s, MARKS[tone][2], head)}${edge(`${'─'.repeat(w - 3 - visible(head))}╮`)}`
    : edge(`╭${'─'.repeat(w - 2)}╮`);
  const rows = lines.flatMap((l) =>
    wrap(l.text, l.label === undefined ? inner : inner - PANEL_LABEL).map((t, i) => {
      const name = l.label === undefined ? '' : paint(s, 'dim', (i ? '' : l.label).padEnd(PANEL_LABEL));
      const pad = inner - visible(name) - visible(t);
      const left = l.center ? Math.floor(pad / 2) : 0;
      const body = `${' '.repeat(left)}${name}${l.role ? paint(s, l.role, t) : t}${' '.repeat(pad - left)}`;
      return `${edge('│')}${fill(` ${body} `)}${edge('│')}`;
    }),
  );
  return [top, ...rows, edge(`╰${'─'.repeat(w - 2)}╯`)];
}

export interface NextStep {
  what: string;
  run: string; // the exact command, or a link
}

// After the summary, only when there is something to do: each thing with the command or link that does it.
export function nextLines(s: Style, w: number, steps: NextStep[]): string[] {
  if (!steps.length) return [];
  const out = ['', paint(s, 'title', 'Next')];
  for (const n of steps) {
    const what = wrap(n.what, w - 4);
    out.push(...what.map((l, i) => `${i ? '  ' : `${paint(s, 'ok', '→')} `}${l}`));
    out.push(...wrap(n.run, w - 4).map((l) => `  ${paint(s, 'okBold', l)}`));
  }
  return out;
}

// A failure, for the panel: a short headline, and the last lines of the output that came with it. A command's
// failure ("docker build -t … failed (1): <output>") is named by its first words, not its whole command line.
export function failureOf(message: string, tail = 6): { headline: string; lines: string[] } {
  const ran = /^(\S+(?: [a-z][\w-]*)?)\b[^\n]*? failed \((\d+)\): ?([\s\S]*)$/.exec(message);
  const [headline, rest] = ran
    ? [`${ran[1]} failed (exit ${ran[2]})`, ran[3] ?? '']
    : [message.split('\n')[0] ?? '', message.split('\n').slice(1).join('\n')];
  const lines = rest
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => /[\p{L}\p{N}]/u.test(l)); // not blank, not a rule of dashes
  return { headline, lines: lines.slice(-tail) };
}
