// Text helpers for the Discord transport, with no network or state: agent Markdown -> Discord's Markdown, the small grey
// line (-# note), cutting text to a message's 2000 characters, and Discord markup -> plain text.
import { CODE_SPANS, chars, cutAtLine, emoji, head, split } from '../text.ts';

export const LIMIT = 2000; // characters per message (counted in UTF-16 units by Discord)
const ROOM = 1900; // what a piece of a long text may hold in code points: room for a closing fence

// Plain text -> Markdown that shows it verbatim.
export function escapeMd(text: string | null | undefined): string {
  return (text ?? '').replace(/([\\`*_~|>#[\]()-])/g, '\\$1');
}

// One non-code part of Markdown in Discord's dialect: __bold__ (underline there) -> **bold**, headings past three
// levels -> three (Discord has no more), a leading `*`/`+` bullet -> `-`; links, quotes, lists, ~~strike~~ as they are.
function dialect(part: string): string {
  return part
    .replace(/(?<![\p{L}\p{N}_])__(?![\s_])(.+?)(?<![\s_])__(?![\p{L}\p{N}_])/gu, '**$1**')
    .replace(/^#{4,6}\s+/gm, '### ')
    .replace(/^(\s*)[*+]\s+/gm, '$1- ');
}

// The ids the core writes into text (channelRef gives "<#discord:123>", as it reads them back) as Discord reads them.
function wire(text: string): string {
  return text.replace(/<([@#]!?)discord:(\d{15,21})>/g, '<$1$2>');
}

// Agent Markdown -> Discord's. Code spans and fences stay as they are; shortcodes become emoji.
export function toDiscord(md: string | null | undefined): string {
  return wire(emoji(md))
    .split(CODE_SPANS)
    .map((part, i) => (i % 2 === 0 ? dialect(part) : part))
    .join('')
    .trim();
}

// The grey small line under a message (a note).
export function note(line: string | null | undefined): string {
  const text = toDiscord(line).replace(/\s*\n+\s*/g, ' ');
  return text ? `-# ${text}` : '';
}

// Text -> pieces Discord takes (2000 UTF-16 units), cut at line breaks, code fences closed and reopened.
export function chunks(text: string): string[] {
  const out: string[] = [];
  for (const piece of split(text, ROOM)) {
    if (piece.length <= LIMIT) out.push(piece);
    else out.push(...split(piece, Math.floor(ROOM / 2))); // astral characters count twice
  }
  return out;
}

// One message's worth of text: cut with an ellipsis when it is longer.
export function truncate(text: string, limit = ROOM): string {
  if (chars(text) <= limit && text.length <= LIMIT) return text;
  const kept = head(text, Math.min(limit, Math.floor(LIMIT / 2)) - 2);
  return cutAtLine(kept, 1, '\n…');
}

// Discord markup -> plain text: <@id> -> @name, <#id> -> #name, <@&id> -> @role, <:name:id> -> :name:, <url> -> url.
// `who` and `where` name an id (what is known of it), else the id stays.
export function plain(
  text: string | null | undefined,
  who: (id: string) => string,
  where: (id: string) => string,
): string {
  return (text ?? '')
    .replace(/<@!?(?:discord:)?(\d{15,21})>/g, (_m, id: string) => `@${who(id)}`)
    .replace(/<@&(\d{15,21})>/g, '@role')
    .replace(/<#(?:discord:)?(\d{15,21})>/g, (_m, id: string) => `#${where(id) || id}`)
    .replace(/<a?:(\w+):\d{15,21}>/g, ':$1:')
    .replace(/<t:(\d+)(?::[a-zA-Z])?>/g, (_m, s: string) => new Date(Number(s) * 1000).toISOString().slice(0, 16) + 'Z')
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1');
}

// The ids of the people a text tags with <@id>: the only mentions a message may notify.
export function tagged(text: string): string[] {
  return [...new Set([...text.matchAll(/<@!?(\d{15,21})>/g)].map((m) => m[1] ?? ''))].filter(Boolean);
}
