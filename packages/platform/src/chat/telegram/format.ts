// Text helpers for the Telegram transport, with no network or state: rich Markdown, the HTML fallback (Bot API
// parse_mode=HTML) and cutting long text (emoji shortcodes and splitting: text.ts).
import { CODE_SPANS, chars, cutAtLine, emoji, head } from '../text.ts';

// Plain text -> rich Markdown that shows it verbatim (`<`, `&` and `>` are left for safeMd, which turns them into
// entities: a backslash before `>` would show up next to the entity).
export function escapeMd(text: string | null | undefined): string {
  return (text ?? '').replace(/([\\`*_[\]~|$#])/g, '\\$1');
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function closesFence(line: string, fence: string): boolean {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return m?.[1] !== undefined && fence.startsWith(m[1].charAt(0)) && m[1].length >= fence.length;
}

// One Markdown line with `<`, `&` (and a `>` that is not a quote marker) turned into entities, code spans kept.
function inlineSafe(line: string): string {
  const out: string[] = [];
  const n = line.length;
  let i = 0;
  let lead = true;
  while (i < n) {
    const c = line[i] ?? '';
    if (c === '\\' && i + 1 < n) {
      const next = line[i + 1] ?? '';
      out.push(next === '<' ? '&lt;' : next === '&' ? '&amp;' : c + next); // `\<` shows `<` either way
      i += 2;
      lead &&= /\s/.test(next);
      continue;
    }
    if (c === '`') {
      let j = i;
      while (j < n && line[j] === '`') j++;
      let k = j;
      let end = -1;
      while (k < n) {
        // the next run of exactly as many backticks closes the span
        if (line[k] === '`') {
          let e = k;
          while (e < n && line[e] === '`') e++;
          if (e - k === j - i) {
            end = e;
            break;
          }
          k = e;
        } else k++;
      }
      out.push(end > 0 ? line.slice(i, end) : line.slice(i, j));
      i = end > 0 ? end : j;
      lead = false;
      continue;
    }
    if (c === '<') out.push('&lt;');
    else if (c === '&') out.push('&amp;');
    else if (c === '>' && !lead) out.push('&gt;');
    else out.push(c);
    if (lead && !' \t>'.includes(c)) lead = false;
    i++;
  }
  return out.join('');
}

// Untrusted text -> rich Markdown that cannot carry HTML. Telegram's rich Markdown "can contain arbitrary HTML"
// (<tg-button>, <a>, <img>...), so every `<` and `&` outside code spans and closed code fences becomes an entity, and so
// does a `>` that is not a quote marker. Fences stay as they are; their info string is cut to a language name.
export function safeMd(md: string | null | undefined): string {
  const lines = (md ?? '').split('\n');
  const out: string[] = [];
  let fence: string | null = null;
  lines.forEach((line, idx) => {
    if (fence) {
      out.push(line);
      if (closesFence(line, fence)) fence = null;
      return;
    }
    const m = FENCE.exec(line);
    const marks = m?.[1];
    const info = m?.[2] ?? '';
    if (
      marks &&
      !(marks.startsWith('`') && info.includes('`')) &&
      lines.slice(idx + 1).some((x) => closesFence(x, marks))
    ) {
      fence = marks;
      out.push(line.slice(0, line.length - info.length) + info.replace(/[^\p{L}\p{N}_+#.-]/gu, ''));
      return;
    }
    out.push(inlineSafe(line));
  });
  return out.join('\n');
}

export function truncate(text: string, limit: number): string {
  if (chars(text) <= limit) return text;
  const kept = head(text, limit - 40);
  return cutAtLine(kept, 0, '\n\n…');
}

// --- HTML -----------------------------------------------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// Inline Markdown (links, bold, italic, strike) -> Telegram HTML; everything else is escaped.
export function inlineHtml(text: string | null | undefined): string {
  const stash: string[] = [];
  let s = escapeHtml(text ?? '');
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    stash.push(`<a href="${url.replaceAll('"', '%22')}">${label}</a>`);
    return `${stash.length - 1}`; // a private-use character marks a link's place
  });
  s = s.replace(
    /\*\*(.+?)\*\*|__(.+?)__/g,
    (_m, a: string | undefined, b: string | undefined) => `<b>${a ?? b ?? ''}</b>`,
  );
  s = s.replace(/~~(.+?)~~/g, '<s>$1</s>');
  s = s.replace(/(?<![\p{L}\p{N}_*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\p{L}\p{N}_*])/gu, '<i>$1</i>');
  s = s.replace(/(?<![\p{L}\p{N}_])_(?![\s_])(.+?)(?<![\s_])_(?![\p{L}\p{N}_])/gu, '<i>$1</i>');
  return s.replace(/(\d+)/g, (_m, n: string) => stash[Number(n)] ?? '');
}

function blocks(text: string): string {
  const out: string[] = [];
  const quote: string[] = [];
  const flush = (): void => {
    if (quote.length) {
      out.push(`<blockquote>${quote.map((q) => inlineHtml(q)).join('\n')}</blockquote>`);
      quote.length = 0;
    }
  };
  for (const line of text.split('\n')) {
    const q = /^\s*>\s?(.*)$/.exec(line);
    if (q) {
      quote.push(q[1] ?? '');
      continue;
    }
    flush();
    const h = /^#{1,6}\s+(.+)$/.exec(line);
    if (h) {
      out.push(`<b>${inlineHtml(h[1])}</b>`);
      continue;
    }
    const b = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    out.push(b ? `${b[1] ?? ''}• ${inlineHtml(b[2])}` : inlineHtml(line));
  }
  flush();
  return out.join('\n');
}

// Markdown -> the HTML subset sendMessage/editMessageText accept (parse_mode=HTML).
export function toHtml(md: string | null | undefined): string {
  const out: string[] = [];
  (md ?? '').split(CODE_SPANS).forEach((part, i) => {
    if (i % 2 === 0) out.push(blocks(part));
    else if (part.startsWith('```')) {
      const body = part.slice(3, -3).replace(/^[\p{L}\p{N}_+-]*\n/u, '');
      out.push(`<pre>${escapeHtml(body.replace(/^\n+|\n+$/g, ''))}</pre>`);
    } else out.push(`<code>${escapeHtml(part.slice(1, -1))}</code>`);
  });
  return out.join('');
}

// The grey line of a rich message.
export function footer(note: string): string {
  return `<footer>${inlineHtml(emoji(note))}</footer>`;
}
