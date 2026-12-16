// Text helpers for the WhatsApp transport, with no network or state: Markdown -> WhatsApp's own markup (*bold*,
// _italic_, ~strike~, ``` blocks, `code`, > quotes), the signature every message starts with, and cutting an answer
// into at most MESSAGES messages.
import { CODE_SPANS, chars, emoji, split } from '../text.ts';

export const LIMIT = 4000; // characters per message (WhatsApp takes more; long ones read badly on a phone)
export const MESSAGES = 3; // per answer; a longer one goes as a file
export const CAPTION = 1000; // a file's caption
const BOLD = '\u0001'; // stands for WhatsApp's * while italics are converted

// What every message it sends starts with: who is writing from the owner's phone.
export function signature(name: string): string {
  return `*${name}:* `;
}

function inline(s: string): string {
  // [label](url) -> 'label (url)': WhatsApp shows bare URLs only
  let out = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) =>
    label === url ? url : `${label} (${url})`,
  );
  out = out.replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_m, a?: string, b?: string) => `${BOLD}${a ?? b ?? ''}${BOLD}`);
  out = out.replace(/~~(.+?)~~/g, '~$1~');
  out = out.replace(/(?<![\p{L}\p{N}_*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\p{L}\p{N}_*])/gu, '_$1_');
  return out.replaceAll(BOLD, '*');
}

// A Markdown table as a monospace block (WhatsApp has no tables): its rule line dropped, cells padded.
function table(rows: string[]): string {
  const cells = rows
    .filter((r) => !/^[\s|:-]+$/.test(r))
    .map((r) =>
      r
        .trim()
        .replace(/^\|+|\|+$/g, '')
        .split('|')
        .map((c) => c.trim()),
    );
  const columns = Math.max(0, ...cells.map((r) => r.length));
  const width = Array.from({ length: columns }, (_, i) => Math.max(...cells.map((r) => r[i]?.length ?? 0)));
  const lines = cells.map((r) =>
    r
      .map((c, i) => c.padEnd(width[i] ?? 0))
      .join('  ')
      .trimEnd(),
  );
  return '```\n' + lines.join('\n') + '\n```';
}

function blocks(text: string): string {
  const out: string[] = [];
  let rows: string[] = [];
  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('|')) {
      rows.push(line);
      continue;
    }
    if (rows.length) {
      out.push(table(rows));
      rows = [];
    }
    const h = /^\s*#{1,6}\s+(.+)$/.exec(line);
    if (h) {
      out.push(`*${inline(h[1] ?? '').replaceAll('*', '')}*`);
      continue;
    }
    const b = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    out.push(b ? `${b[1] ?? ''}- ${inline(b[2] ?? '')}` : inline(line));
  }
  if (rows.length) out.push(table(rows));
  return out.join('\n');
}

// Markdown (with Slack-style emoji shortcodes) -> WhatsApp markup; a note is its last line, in italics.
export function render(md: string | null | undefined, note: string | null = null): string {
  const out: string[] = [];
  emoji(md ?? '')
    .split(CODE_SPANS)
    .forEach((part, i) => {
      if (i % 2 === 0) out.push(blocks(part));
      else if (part.startsWith('```'))
        out.push(
          '```' +
            part
              .slice(3, -3)
              .replace(/^[\w+-]*\n/, '\n')
              .replace(/\n+$/, '') +
            '\n```',
        );
      else out.push(part);
    });
  const body = out.join('').trim();
  const line = inline(emoji(note ?? ''))
    .trim()
    .replace(/^_+|_+$/g, '');
  return line ? `${body}\n\n_${line}_`.trim() : body;
}

// The messages a text goes out as: at most MESSAGES of LIMIT characters ([] when it needs more: send a file).
export function pieces(text: string): string[] {
  const parts = text ? split(text, LIMIT) : [];
  return parts.length <= MESSAGES ? parts : [];
}

// A file's caption, or null when it is too long for one (it then goes as a message before the files).
export function caption(text: string): string | null {
  return chars(text) <= CAPTION ? text : null;
}
