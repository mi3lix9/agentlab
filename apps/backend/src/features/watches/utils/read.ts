// A connected tool's answer read as data, with no model: the release signal's list of deploys (release.ts). Anything
// that doesn't fit is a ReadError saying why.
import type { Path } from './spec.ts';

export class ReadError extends Error {}

export interface Answer {
  isError?: boolean | undefined;
  content?: unknown;
  structuredContent?: unknown;
}

export function textOf(answer: Answer): string {
  const parts = Array.isArray(answer.content) ? answer.content : [];
  return parts
    .map((p: unknown) =>
      p && typeof p === 'object' && (p as { type?: unknown }).type === 'text'
        ? String((p as { text?: unknown }).text)
        : '',
    )
    .join('\n');
}

// The answer as data: its structured content, its text as JSON, or the JSON object in its text.
export function parsed(answer: Answer): unknown {
  const text = textOf(answer);
  if (answer.isError) throw new ReadError(`the tool answered an error: ${text.slice(0, 300)}`);
  if (answer.structuredContent !== undefined) return answer.structuredContent;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.search(/[[{]/);
    if (start >= 0) {
      try {
        return JSON.parse(text.slice(start, Math.max(text.lastIndexOf('}'), text.lastIndexOf(']')) + 1));
      } catch {
        // not JSON either: said below
      }
    }
  }
  throw new ReadError(`the answer is not JSON: ${text.slice(0, 200)}`);
}

export function at(value: unknown, path: Path): unknown {
  let here = value;
  for (const key of path) {
    if (typeof key === 'number') here = Array.isArray(here) ? here[key] : undefined;
    else
      here =
        here && typeof here === 'object' && !Array.isArray(here) ? (here as Record<string, unknown>)[key] : undefined;
  }
  return here;
}
