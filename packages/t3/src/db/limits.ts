// Usage limits (Claude's 5-hour or weekly, Codex's, an account pool's): told apart from passing errors, with the time
// they reset. Times are epoch ms; a time without a zone is in local (the cluster's) time.
import { isRecord } from '@agentlab/platform/utils/json';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '@agentlab/platform/utils/time';

export type Hit = [hit: boolean, resetsAt: number | null];

const LIMIT =
  /usage limit|limit reached|hit your (?:[\w-]+ )?limit|\b(?:5|five)-hour limit|weekly limit|limit (?:will )?resets?/i;
const EPOCH = /\|\s*(\d{10})\b/; // "Claude AI usage limit reached|1794783000"
const IN = /\b(?:resets?|try again)\s+in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m)\b(?:\s|,|and)*)+)/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const AT = new RegExp(
  String.raw`\b(?:resets?|reset at|try again at|available (?:again )?at|until)\s+(?:at\s+|on\s+)?` +
    String.raw`(?:(?<month>${MONTHS.join('|')})[a-z]*\.?\s+(?<day>\d{1,2})(?:st|nd|rd|th)?,?\s*(?:(?<year>\d{4}),?\s*)?` +
    String.raw`(?:at\s+)?)?(?<h>\d{1,2})(?::(?<m>\d{2}))?\s*(?<ampm>[ap]\.?\s?m\.?)?(?![\w:])` +
    String.raw`(?:\s*\(?(?<zone>[A-Za-z]+/[A-Za-z_]+(?:/[A-Za-z_]+)?|UTC|GMT)\)?)?`,
  'gi',
);
// a longer answer is real work that mentions limits, not the notice itself
export const NOTICE = 200;

function textOf(value: unknown): string {
  if (!value) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

// [true, reset or null] when the text tells of a usage limit, else [false, null].
export function parse(text: unknown, now?: number): Hit {
  const s = textOf(text);
  if (!LIMIT.test(s)) return [false, null];
  return [true, resetsAt(s, now)];
}

// The same from a T3 `error` turn item (JSON): failure.class 'usage_limit' with failure.resetAt, else its text.
export function fromError(payload: string, now?: number): Hit {
  let item: unknown;
  try {
    item = payload ? JSON.parse(payload) : {};
  } catch {
    return parse(payload, now);
  }
  if (!isRecord(item)) return [false, null];
  const failure = isRecord(item['failure']) ? item['failure'] : undefined;
  if (failure?.['class'] === 'usage_limit') {
    return [true, iso(failure['resetAt']) ?? resetsAt(failure['message'], now)];
  }
  const parts = [item['title'], failure?.['message'], item['message']].filter(Boolean).map(textOf);
  return parse(parts.join(' · '), now);
}

// A run that stopped at `at`: [true, reset or null] when a usage limit stopped it, read from its error item (T3's
// JSON, '' if none) and what it said, newest last. An account pool's limit reaches T3 as the chat's text while its
// error item has no reset time; a run that ended normally counts only if its last words are a short notice.
export function fromRun(error: string, said: Iterable<string>, at: number): Hit {
  const texts = [...said].map((t) => t || '');
  const [hit, reset] = error ? fromError(error, at) : [false, null];
  if (!hit) {
    const last = texts.at(-1) ?? '';
    return last.length <= NOTICE ? parse(last, at) : [false, null];
  }
  if (reset !== null) return [true, reset];
  for (const t of texts.toReversed()) {
    const r = resetsAt(t, at);
    if (r !== null) return [true, r];
  }
  return [true, null];
}

// When the limit resets, read leniently from the text.
export function resetsAt(text: unknown, now: number = Date.now()): number | null {
  const s = textOf(text);
  const epoch = EPOCH.exec(s);
  if (epoch?.[1]) return Number(epoch[1]) * 1000; // Claude's notice gives epoch seconds
  const span = IN.exec(s);
  if (span?.[1]) return now + spanMs(span[1]);
  for (const m of s.matchAll(AT)) {
    const g = m.groups ?? {};
    if (!g['ampm'] && !g['m']) continue; // a bare number ("resets 5") is no time
    const at = clock(g, now);
    if (at !== null) return at;
  }
  return null;
}

const UNITS: Record<string, number> = { d: DAY_MS, h: HOUR_MS, m: MINUTE_MS };

function spanMs(text: string): number {
  let total = 0;
  for (const [, n, unit] of text.matchAll(/(\d+)\s*([a-z]+)/gi)) {
    total += Number(n) * (UNITS[(unit ?? '').charAt(0).toLowerCase()] ?? 0);
  }
  return total;
}

function zoneOf(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const zone = name.toUpperCase() === 'GMT' ? 'UTC' : name;
  try {
    // throws on a zone Intl does not know
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone ? zone : undefined;
  } catch {
    return undefined;
  }
}

interface Day {
  year: number;
  month: number; // 1-12
  day: number;
}

// The calendar day of an instant in a zone (local without one).
function dayIn(at: number, zone: string | undefined): Day {
  const date = new Date(at);
  if (!zone) return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() };
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(date);
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return { year: part('year'), month: part('month'), day: part('day') };
}

// How far a zone's wall clock is ahead of UTC at an instant, in ms.
function offsetAt(at: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(at));
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'));
  return wall - Math.floor(at / 1000) * 1000;
}

function daysIn(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// A wall-clock time in a zone (local without one) as epoch ms; null for a day the month doesn't have.
function wallTime(day: Day, h: number, m: number, zone: string | undefined): number | null {
  if (day.month < 1 || day.month > 12 || day.day < 1 || day.day > daysIn(day.year, day.month)) return null;
  if (!zone) return new Date(day.year, day.month - 1, day.day, h, m).getTime();
  const guess = Date.UTC(day.year, day.month - 1, day.day, h, m);
  const first = guess - offsetAt(guess, zone);
  return guess - offsetAt(first, zone);
}

function nextDay(day: Day): Day {
  const date = new Date(Date.UTC(day.year, day.month - 1, day.day + 1));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function clock(g: Record<string, string | undefined>, now: number): number | null {
  let h = Number(g['h']);
  const mins = Number(g['m'] ?? 0);
  const ampm = (g['ampm'] ?? '').toLowerCase().charAt(0);
  if (ampm) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (ampm === 'p' ? 12 : 0);
  }
  if (h > 23 || mins > 59) return null;
  const zone = zoneOf(g['zone']);
  const today = dayIn(now, zone);
  if (g['month']) {
    const month = MONTHS.indexOf(g['month'].slice(0, 3).toLowerCase()) + 1;
    const year = g['year'] ? Number(g['year']) : today.year;
    const at = wallTime({ year, month, day: Number(g['day']) }, h, mins, zone);
    if (at === null) return null;
    if (!g['year'] && at < now - DAY_MS)
      return wallTime({ year: year + 1, month, day: Number(g['day']) }, h, mins, zone);
    return at;
  }
  const at = wallTime(today, h, mins, zone);
  if (at === null) return null;
  // a time already past today means tomorrow
  return at < now - 5 * MINUTE_MS ? wallTime(nextDay(today), h, mins, zone) : at;
}

function iso(value: unknown): number | null {
  if (!value) return null;
  const ms = Date.parse(textOf(value));
  return Number.isNaN(ms) ? null : ms;
}
