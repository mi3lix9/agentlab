import { extname } from 'node:path';

// Small text helpers with no chat app or T3 access: emoji shortcodes, splitting long text for the transports that
// render Markdown themselves (Telegram, WhatsApp), Slack's mrkdwn.

// Slack-style shortcodes the shared code writes -> Unicode. Anything not listed is dropped.
export const EMOJI: Readonly<Record<string, string>> = {
  warning: '⚠️',
  white_check_mark: '✅',
  heavy_check_mark: '✔️',
  x: '❌',
  black_square_for_stop: '⏹️',
  bar_chart: '📊',
  seedling: '🌱',
  no_entry_sign: '🚫',
  no_entry: '⛔',
  mag: '🔍',
  hourglass_flowing_sand: '⏳',
  hourglass: '⌛',
  raised_hand: '✋',
  outbox_tray: '📤',
  inbox_tray: '📥',
  pencil2: '✏️',
  eyes: '👀',
  double_vertical_bar: '⏸️',
  trophy: '🏆',
  octagonal_sign: '🛑',
  link: '🔗',
  jigsaw: '🧩',
  checkered_flag: '🏁',
  wastebasket: '🗑️',
  question: '❓',
  grey_question: '❔',
  point_up: '☝️',
  package: '📦',
  newspaper: '📰',
  key: '🔑',
  handshake: '🤝',
  bulb: '💡',
  ballot_box_with_ballot: '🗳️',
  arrows_counterclockwise: '🔄',
  rocket: '🚀',
  tada: '🎉',
  fire: '🔥',
  thumbsup: '👍',
  '+1': '👍',
  thumbsdown: '👎',
  '-1': '👎',
  pray: '🙏',
  bug: '🐛',
  memo: '📝',
  clipboard: '📋',
  lock: '🔒',
  unlock: '🔓',
  speech_balloon: '💬',
  camera: '📷',
  tv: '📺',
  bell: '🔔',
  zap: '⚡',
  robot_face: '🤖',
  thinking_face: '🤔',
  wave: '👋',
  heart: '❤️',
  hammer_and_wrench: '🛠️',
  wrench: '🔧',
  sparkles: '✨',
  star: '⭐',
  calendar: '📅',
  clock3: '🕒',
  books: '📚',
  paperclip: '📎',
  leftwards_arrow_with_hook: '↩️',
};

const SHORTCODE = /(?<![\w:]):([a-z+-][a-z_0-9+-]*):(?![\w:])( ?)/g;
export const CODE_SPANS = /(```[\s\S]*?```|`[^`\n]*`)/; // split by it: odd parts are code spans and fences

export function firstSentence(text: string | null | undefined, limit = 180): string {
  const t = (text ?? '')
    .replace(/[*_`#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const m = /^(.+?[.!?])(\s|$)/.exec(t);
  const one = m?.[1] ?? t;
  if (chars(one) <= limit) return one;
  const cut = head(one, limit - 1);
  const space = cut.lastIndexOf(' ');
  return `${space >= 0 ? cut.slice(0, space) : cut}…`;
}

// Length and head in characters (code points), as Python counts: an emoji is one and is never cut in half.
export function chars(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

export function head(s: string, n: number): string {
  if (n <= 0) return '';
  let out = '';
  let i = 0;
  for (const c of s) {
    if (i++ >= n) break;
    out += c;
  }
  return out;
}

// Python's f'{x:.0f}' rounds half to even; Math.round would read 2.5 min as 3.
function roundHalfEven(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

export function mins(sec: number): string {
  return sec >= 90 ? `${roundHalfEven(sec / 60)} min` : `${roundHalfEven(Math.max(sec, 1))} s`;
}

export function quote(text: unknown): string {
  return `> ${splitLines(String(text)).join('\n> ')}`;
}

// Python's str.splitlines(): every line break it knows, and no empty line after a final one.
export function splitLines(s: string): string[] {
  // oxlint-disable-next-line no-control-regex -- \x1c-\x1e are line breaks to Python
  const lines = s.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

// ':seedling: thinking' -> 'thinking'.
export function noEmoji(text: string | null | undefined): string {
  return (text ?? '').replace(/:[a-z0-9_+-]+:\s*/g, '');
}

// ':white_check_mark: Done' -> '✅ Done'; unknown shortcodes are dropped. Code spans are left alone.
export function emoji(text: string | null | undefined): string {
  const parts = (text ?? '').split(CODE_SPANS);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = (parts[i] ?? '').replace(SHORTCODE, (_m, code: string, space: string) => {
      const e = EMOJI[code];
      return e === undefined ? '' : e + space;
    });
  }
  return parts.join('');
}

// Cut text into pieces of at most `limit` characters at line breaks, closing and reopening code fences.
export function split(text: string, limit: number): string[] {
  if (chars(text) <= limit) return [text];
  const room = limit - 8; // for a closing fence
  const lines: string[] = [];
  for (const raw of text.split('\n')) {
    let line = raw;
    while (chars(line) > room) {
      const piece = head(line, room);
      lines.push(piece);
      line = line.slice(piece.length);
    }
    lines.push(line);
  }
  const chunks: string[] = [];
  let cur: string[] = [];
  let size = 0;
  let fence: string | null = null;
  for (const line of lines) {
    if (cur.length && size + chars(line) + 1 > room) {
      chunks.push(cur.join('\n') + (fence ? '\n```' : ''));
      cur = fence ? [fence] : [];
      size = fence ? chars(fence) + 1 : 0;
    }
    cur.push(line);
    size += chars(line) + 1;
    if (line.trimStart().startsWith('```')) fence = fence ? null : line.trim();
  }
  if (cur.length) chunks.push(cur.join('\n'));
  return chunks.map((c) => c.replace(/^\n+|\n+$/g, '')).filter((c) => c.trim());
}

// Drop a leading @-mention of the companion (an id in `addressed`); any other mention is part of the ask.
export function withoutMention(text: string | null | undefined, addressed: ReadonlySet<string>): string {
  const t = text ?? '';
  const m = /^\s*<@([A-Z0-9]+)>\s*/.exec(t);
  return m?.[1] !== undefined && addressed.has(m[1]) ? t.slice(m[0].length) : t;
}

// Addressing the companion by name, no tag: the name opens the message ("Kai, …", "hey @kai …") or closes it after a comma ("…, Kai?").
// A longer word or a possessive ("Kaiser", "Kai's") is not the name.
const NOT_WORD = String.raw`(?![\p{L}\p{N}_'’])`;
function nameOpens(name: string): RegExp {
  return new RegExp(
    String.raw`^\s*(?:(?:hey|hi|hello|yo|ok|okay)[\s,]+)?@?${escapeRe(name)}${NOT_WORD}[\s,:;.!?-]*`,
    'iu',
  );
}

export function callsName(text: string | null | undefined, name: string): boolean {
  const t = text ?? '';
  if (!name.trim() || !t.trim()) return false;
  const ends = new RegExp(String.raw`,\s*@?${escapeRe(name)}\s*[.!?]*\s*$`, 'iu');
  return nameOpens(name).test(t) || ends.test(t);
}

// The words after the name that opened the message (as is when it didn't).
export function withoutName(text: string | null | undefined, name: string): string {
  const t = text ?? '';
  return name.trim() ? t.replace(nameOpens(name), '') : t;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Agent Markdown -> Slack mrkdwn.
export function toSlack(md: string | null | undefined, limit = 3500): string {
  let t = md ?? '';
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<$2|$1>');
  t = t.replace(/^#{1,6}\s*(.+)$/gm, '*$1*');
  t = t.replace(/\*\*(.+?)\*\*/g, '*$1*');
  t = t.replace(/^(\s*)[-*]\s+/gm, '$1• ');
  if (chars(t) <= limit) return t;
  const cut = head(t, limit);
  const nl = cut.lastIndexOf('\n');
  return `${nl >= 0 ? cut.slice(0, nl) : cut}\n…_(the rest is in the T3 chat)_`;
}

// The Python str.split() of whitespace: words, no empties.
export function words(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

// A value the agent or an app handed over, as text: strings as they are, numbers and booleans spelled, nothing as ''.
export function str(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  if (v === null || v === undefined) return '';
  return JSON.stringify(v);
}

// Drop the oldest entries of a map (it keeps insertion order) down to `limit`.
export function cap(m: Map<string, unknown>, limit: number): void {
  for (const k of m.keys()) {
    if (m.size <= limit) break;
    m.delete(k);
  }
}

// fname, or fname_2, fname_3... when this name is taken (files must not overwrite each other); the name is then taken.
export function freeName(fname: string, taken: Set<string>): string {
  const ext = extname(fname);
  const stem = fname.slice(0, fname.length - ext.length);
  let name = fname;
  for (let n = 2; taken.has(name); n++) name = `${stem}_${n}${ext}`;
  taken.add(name);
  return name;
}
