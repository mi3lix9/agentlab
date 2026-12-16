// Markdown and chat text made into short notification text.
import { oneLine } from '@agentlab/core/text-rules';

export const FULL = 1500; // characters of detail kept

function cut(t: string, limit: number): string {
  if (t.length <= limit) return t;
  const head = t.slice(0, limit - 1);
  const space = head.lastIndexOf(' ');
  return `${space < 0 ? head : head.slice(0, space)}…`;
}

// Markdown -> readable notification text.
export function plain(text: string | null | undefined, limit = FULL): string {
  let t = (text ?? '').replace(/```[\s\S]*?```/g, '[code]');
  t = t.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1'); // links -> their text
  t = t.replace(/^\s*[-*+]\s+/gm, '• ');
  t = t.replace(/^\s*#+\s*/gm, '');
  t = t.replace(/(\*\*|__|`)/g, ''); // bold / code marks (a single _ in names stays)
  t = t.replace(/(?<!\w)[*_](\S[^*_\n]*?)[*_](?!\w)/g, '$1'); // *italic* / _italic_
  t = t.replace(/^\s*>\s?/gm, '');
  t = t.replace(/[ \t]+/g, ' ');
  t = t.replace(/\n\s*\n+/g, '\n\n').trim();
  return cut(t, limit);
}

export function short(text: string | null | undefined, limit = 120): string {
  return cut(oneLine(text ?? ''), limit);
}

export function firstSentence(text: string | null | undefined): string {
  const t = oneLine(text ?? '');
  const m = /^(.+?[.!?])(\s|$)/.exec(t);
  return short(m ? m[1] : t);
}

export function lastQuestion(text: string | null | undefined): string {
  const qs = (text ?? '').match(/[^.!?\n]*\?/g);
  const last = qs?.at(-1);
  return last !== undefined ? short(last.trim()) : firstSentence(text);
}

export function endsWithQuestion(text: string | null | undefined): boolean {
  return (text ?? '').replace(/[\s*_`)]+$/, '').endsWith('?');
}
