// The Markdown editor's text changes, pure: each takes the text and its selection and gives the new text and
// selection, so the editor only applies them.
import { TASK } from '@/shared/utils/markdown';

export interface Edit {
  value: string;
  start: number;
  end: number;
}

const ITEM = /^(\s*)([-*+]|\d+[.)])(\s+)(\[[ xX]\]\s+)?(.*)$/;

const lineAt = (value: string, at: number) => {
  const from = value.lastIndexOf('\n', at - 1) + 1;
  const to = value.indexOf('\n', at);
  return { from, to: to === -1 ? value.length : to };
};

/** Enter in a list item: the next item, numbered on and unticked; Enter in an empty item ends the list with a blank
 * line (so what follows is not read as part of the last item). Null when the caret is not in a list item. */
export function continueList(value: string, start: number, end: number): Edit | null {
  if (start !== end) return null;
  const { from, to } = lineAt(value, start);
  const m = ITEM.exec(value.slice(from, to));
  if (!m) return null;
  const [, indent = '', marker = '', gap = ' ', task, text = ''] = m;
  if (!text.trim() && start === to) {
    const next = `${value.slice(0, from)}\n${value.slice(to)}`;
    return { value: next, start: from + 1, end: from + 1 };
  }
  const number = /^(\d+)([.)])$/.exec(marker);
  const nextMarker = number ? `${Number(number[1]) + 1}${number[2]}` : marker;
  const insert = `\n${indent}${nextMarker}${gap}${task ? '[ ] ' : ''}`;
  const out = value.slice(0, start) + insert + value.slice(end);
  return { value: out, start: start + insert.length, end: start + insert.length };
}

/** **bold**, _italic_ or `code` around the selection (taken off when it is already there); an empty selection gets
 * the pair with the caret between. */
export function wrap(value: string, start: number, end: number, mark: string): Edit {
  const inner = value.slice(start, end);
  const outside = value.slice(start - mark.length, start) === mark && value.slice(end, end + mark.length) === mark;
  if (outside && inner)
    return {
      value: value.slice(0, start - mark.length) + inner + value.slice(end + mark.length),
      start: start - mark.length,
      end: end - mark.length,
    };
  return {
    value: value.slice(0, start) + mark + inner + mark + value.slice(end),
    start: start + mark.length,
    end: end + mark.length,
  };
}

/** A link: the selection as its text and `url` (or the url selected, to type it). */
export function link(value: string, start: number, end: number, url = ''): Edit {
  const inner = value.slice(start, end);
  const out = `${value.slice(0, start)}[${inner}](${url || 'url'})${value.slice(end)}`;
  if (url) {
    const at = start + inner.length + url.length + 4;
    return { value: out, start: at, end: at };
  }
  const at = start + inner.length + 3;
  return { value: out, start: at, end: at + 3 };
}

export const isUrl = (s: string) => /^https?:\/\/\S+$/.test(s.trim());

const LIST_IS = {
  bullet: /^(\s*)[-*+]\s+(?!\[[ xX]\]\s)/,
  number: /^(\s*)\d+[.)]\s+/,
  task: /^(\s*)[-*+]\s+\[[ xX]\]\s+/,
};
const LIST_MARK = { bullet: '- ', number: '', task: '- [ ] ' };

/** Each selected line made a bullet (`-`), numbered (`1.`) or checklist (`- [ ]`) item, or plain again when all
 * already are. */
export function toggleList(value: string, start: number, end: number, kind: 'bullet' | 'number' | 'task'): Edit {
  const from = lineAt(value, start).from;
  const to = lineAt(value, end).to;
  const lines = value.slice(from, to).split('\n');
  const is = LIST_IS[kind];
  const all = lines.every((l) => is.test(l));
  const next = lines.map((l, i) => {
    if (all) return l.replace(is, '$1');
    const bare = l.replace(/^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '$1');
    const lead = /^\s*/.exec(bare)?.[0] ?? '';
    return `${lead}${kind === 'number' ? `${i + 1}. ` : LIST_MARK[kind]}${bare.slice(lead.length)}`;
  });
  const body = next.join('\n');
  return { value: value.slice(0, from) + body + value.slice(to), start: from, end: from + body.length };
}

/** Each selected line quoted (`> `), or plain again when all already are. */
export function toggleQuote(value: string, start: number, end: number): Edit {
  const from = lineAt(value, start).from;
  const to = lineAt(value, end).to;
  const lines = value.slice(from, to).split('\n');
  const all = lines.every((l) => /^>\s?/.test(l));
  const body = lines.map((l) => (all ? l.replace(/^>\s?/, '') : `> ${l}`)).join('\n');
  return { value: value.slice(0, from) + body + value.slice(to), start: from + body.length, end: from + body.length };
}

/** `code` around a selection on one line; a fenced block around a selection of lines. */
export function code(value: string, start: number, end: number): Edit {
  if (!value.slice(start, end).includes('\n')) return wrap(value, start, end, '`');
  const from = lineAt(value, start).from;
  const to = lineAt(value, end).to;
  const body = `\`\`\`\n${value.slice(from, to)}\n\`\`\``;
  return { value: value.slice(0, from) + body + value.slice(to), start: from + 4, end: from + body.length - 4 };
}

/** An `@` at the caret, after a space when it would join a word, to start a mention. */
export function mentionAt(value: string, start: number, end: number): Edit {
  const insert = start > 0 && /\S/.test(value.charAt(start - 1)) ? ' @' : '@';
  const at = start + insert.length;
  return { value: value.slice(0, start) + insert + value.slice(end), start: at, end: at };
}

/** The text that holds a file's place while it uploads: an image of no address, its alt text saying so. */
export const uploadMark = (id: string, name: string) => `![Uploading ${name.replace(/[[\]\n]/g, '')}…](#${id})`;

/** Whether a file is still uploading into the text (its place is held): it is not sent until it is in. */
export const isUploading = (value: string) => /!\[Uploading [^\]\n]*…\]\(#[0-9a-f]{8}\)/.test(value);

/** A file's place at the selection while it uploads: on a line of its own, the caret after it. */
export function startUpload(value: string, start: number, end: number, mark: string): Edit {
  const before = start > 0 && value.charAt(start - 1) !== '\n' ? '\n' : '';
  const after = end < value.length && value.charAt(end) !== '\n' ? '\n' : '';
  const insert = before + mark + after;
  const at = start + before.length + mark.length;
  return { value: value.slice(0, start) + insert + value.slice(end), start: at, end: at };
}

/** The uploaded file's Markdown in its place; '' takes the place away (with its line when it was alone on it). When
 * the place was deleted meanwhile, the Markdown goes at the end. */
export function endUpload(value: string, mark: string, markdown: string): string {
  const at = value.indexOf(mark);
  if (at === -1) return markdown ? `${value}${value && !value.endsWith('\n') ? '\n' : ''}${markdown}` : value;
  const end = at + mark.length;
  if (markdown) return value.slice(0, at) + markdown + value.slice(end);
  const alone = (at === 0 || value.charAt(at - 1) === '\n') && (end === value.length || value.charAt(end) === '\n');
  if (!alone) return value.slice(0, at) + value.slice(end);
  // its line goes with it: the newline after it, or the one before when it was the last line
  return value.charAt(end) === '\n' ? value.slice(0, at) + value.slice(end + 1) : value.slice(0, Math.max(0, at - 1));
}

/** Tab (or Shift+Tab) in a list item: it moves in (or out) one level. Null outside a list. */
export function indent(value: string, start: number, end: number, out: boolean): Edit | null {
  const { from, to } = lineAt(value, start);
  if (lineAt(value, end).from !== from || !ITEM.test(value.slice(from, to))) return null;
  if (!out) return { value: `${value.slice(0, from)}  ${value.slice(from)}`, start: start + 2, end: end + 2 };
  const cut = Math.min(2, /^ */.exec(value.slice(from))?.[0].length ?? 0);
  if (!cut) return { value, start, end };
  return {
    value: value.slice(0, from) + value.slice(from + cut),
    start: Math.max(from, start - cut),
    end: Math.max(from, end - cut),
  };
}

/** The `n`th task's box ticked or unticked. */
export function toggleTask(body: string, n: number): string {
  let i = 0;
  return body.replace(TASK, (whole, lead: string, mark: string) =>
    i++ === n ? `${lead}[${mark === ' ' ? 'x' : ' '}]` : whole,
  );
}
