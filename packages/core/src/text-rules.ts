// Small text rules the web app, the backend and agentctl share.

/** A count and its noun: "1 file", "3 files"; `many` is the plural when adding an s is wrong ("2 processes"). */
export function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`;
}

/** What went wrong, in words: an error's message, a plain value as text, an object as JSON. */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error !== 'object' || error === null) return String(error);
  try {
    return JSON.stringify(error);
  } catch {
    return 'an object that refers to itself'; // a cycle: no JSON
  }
}

/** Text with its first letter in capitals: "pipeline step" -> "Pipeline step". */
export function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Text cut to `max` characters, the last of them an ellipsis when something was left out. */
export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** Text as one line: trimmed, with each run of white space made one space. */
export function oneLine(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/** An age in ms as a reason says it: whole days from a day on ("3 d"), else hours, at least one ("5 h"). */
export function ageText(ms: number): string {
  const hour = 3_600_000;
  const day = 24 * hour;
  return ms >= day ? `${Math.floor(ms / day)} d` : `${Math.max(1, Math.round(ms / hour))} h`;
}

/** Text as a slug: accents dropped, lower case, runs of other characters one dash, no dash at either end, cut to `max`. */
export function slugify(text: string, max: number): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
}

/** How long ago something was, in whole minutes: "5 min ago" (never negative). */
export function minutesAgo(ms: number): string {
  return `${Math.max(0, Math.round(ms / 60_000))} min ago`;
}

/** The package's own name for a held entry: npm:zod -> zod. */
export function shortName(name: string): string {
  return name.includes(':') ? name.slice(name.indexOf(':') + 1) : name;
}

/** An image's tag for a held image reference (gtstef/filebrowser:2.1.0-stable@sha256:... -> 2.1.0-stable). */
export function shortVersion(version: string): string {
  const named = version.split('@')[0] ?? version;
  return named.includes(':') ? named.slice(named.lastIndexOf(':') + 1) : named;
}

/** Text matched literally inside a RegExp, with or without the u flag. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
