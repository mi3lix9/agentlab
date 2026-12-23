import { gigabytes } from '@agentlab/core/size-rules';
import { clip } from '@agentlab/core/text-rules';

// every clock time follows the reader's locale (12 or 24 h), never seconds
const TIME = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const DAY_TIME = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
const MONTH_DAY = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const WEEKDAY = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const DATE_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const at = (ms: number) => new Date(ms);

/** "just now", "12 min ago", "3 h ago"; past a day the weekday and clock ("Thu 2:00 PM"), past a week the date. */
export function ago(t: number | null | undefined, now = Date.now()): string {
  if (!t) return '';
  const d = (now - t) / 1000;
  if (d < 45) return 'just now';
  if (d < 3600) return `${Math.round(d / 60)} min ago`;
  if (d < 86_400) return `${Math.round(d / 3600)} h ago`;
  if (d < 7 * 86_400) return DAY_TIME.format(at(t));
  return MONTH_DAY.format(at(t));
}

/** "now", "5m", "2h", "3d", then "Dec 1": an inbox row's time, as Linear's. */
export function agoShort(t: number | null | undefined, now = Date.now()): string {
  if (!t) return '';
  const d = Math.max(0, now - t) / 1000;
  if (d < 60) return 'now';
  if (d < 3600) return `${Math.floor(d / 60)}m`;
  if (d < 86_400) return `${Math.floor(d / 3600)}h`;
  if (d < 7 * 86_400) return `${Math.floor(d / 86_400)}d`;
  return MONTH_DAY.format(at(t));
}

/** "Dec 1, 2026, 2:05 PM": the whole time, for a tap on a relative one. */
export const exact = (t: number) => DATE_TIME.format(at(t));

/** How long (ms), briefly: 42 s, 12 min, 3 h 5 min. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  const m = Math.floor((s % 3600) / 60);
  return m ? `${Math.floor(s / 3600)} h ${m} min` : `${Math.floor(s / 3600)} h`;
}

/** A longer stretch (ms) in its two largest units: 1 w 2 d, 2 d 20 h, 3 h 49 min, 12 min. */
export function span(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const [w, d, h, m] = [
    Math.floor(s / 604_800),
    Math.floor((s % 604_800) / 86_400),
    Math.floor((s % 86_400) / 3600),
    Math.floor((s % 3600) / 60),
  ];
  if (w) return d ? `${w} w ${d} d` : `${w} w`;
  if (d) return h ? `${d} d ${h} h` : `${d} d`;
  if (h) return m ? `${h} h ${m} min` : `${h} h`;
  return `${Math.max(1, m)} min`;
}

export const gb = (bytes: number | null | undefined, digits = 1) => `${gigabytes(bytes || 0, digits)} GB`;

/** Megabytes (the hub's memory figures) as gigabytes, the number alone: 1536 -> "1.5". */
export const gbFromMB = (mb: number, digits = 1) => (mb / 1024).toFixed(digits);

/** 12,345 in the reader's locale. */
export const thousands = (n: number) => n.toLocaleString();

export const pct = (part: number, whole: number) => (whole ? (100 * part) / whole : 0);

export const toneFor = (p: number) => (p >= 90 ? 'bad' : p >= 75 ? 'warn' : 'ok');

export { capitalize, plural } from '@agentlab/core/text-rules';

/** A failure's first non-empty line; when it ends with ":", the next line's text follows it, so no colon dangles. */
export function reasonLine(reason: string): string {
  const lines = reason
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const first = lines[0] ?? '';
  return first.endsWith(':') && lines[1] ? `${first} ${lines[1]}` : first;
}

/** "Migrate billing to th… +2": the first name, cut short, and how many more (a phone's line is short). */
export function named(names: readonly string[], max = 26): string {
  const [first = '', ...rest] = names;
  const cut = clip(first, max);
  return rest.length ? `${cut} +${rest.length}` : cut;
}

/** 20261028-144742 -> 2026-10-28 14:47 */
export const versionLabel = (v: string) => v.replace(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)\d\d$/, '$1-$2-$3 $4:$5');

/** Strips the stack uuid Coolify appends to container names. */
export const containerLabel = (name: string) => name.replace(/-[a-z0-9]{24}$/, '');

/** "Thu 2:00 PM" (or "Thu 14:00"), in the reader's locale. */
export const clock = (t: number) => DAY_TIME.format(at(t));

/** "2:00 PM" (or "14:00"), in the reader's locale: every clock time in the hub. */
export const timeOfDay = (t: number) => TIME.format(at(t));

/** A time ahead, as briefly as the day allows (a phone's line is short): "6:00 PM" today, "Mon 6:00 PM" within the
 * week, then "Dec 14". */
export function upcoming(t: number, now = Date.now()): string {
  const day = (ms: number) => new Date(ms).toDateString();
  if (day(t) === day(now)) return timeOfDay(t);
  if (t - now < 6 * 86_400_000) return clock(t);
  return MONTH_DAY.format(at(t));
}

/** "Thu, Oct 28" in the reader's locale. */
export const dateLabel = (t: number) =>
  new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

/** A time's day, "Dec 3" in the reader's locale. */
export const monthDay = (t: number) => MONTH_DAY.format(at(t));

/** A day without a time (YYYY-MM-DD, a due date) as "Dec 5" in the reader's locale. */
export function dayMonth(day: string): string {
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  return MONTH_DAY.format(new Date(y, m - 1, d));
}

/** A day without a time (YYYY-MM-DD) as its weekday, "Thu", in the reader's locale. */
export function weekday(day: string): string {
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  return WEEKDAY.format(new Date(y, m - 1, d));
}

/** Today, Yesterday, or the date, for grouping by day. */
export function dayLabel(t: number, now = Date.now()): string {
  const day = (ms: number) => new Date(ms).toDateString();
  if (day(t) === day(now)) return 'Today';
  if (day(t) === day(now - 86_400_000)) return 'Yesterday';
  return dateLabel(t);
}

/** Epoch ms <-> a datetime-local input's value. */
export const toLocalInput = (t: number) => {
  const d = new Date(t);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
export const fromLocalInput = (v: string) => new Date(v).getTime();

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** A Docker size ("27285m", "8g") in the largest unit it fills: 27285m reads "26.6 GB". */
export function dockerSize(v: string): string {
  const m = /^([\d.]+)\s*([kmgt]?)/i.exec(v);
  if (!m) return v;
  let n = Number(m[1]);
  let unit = UNITS.indexOf(m[2] ? `${m[2].toUpperCase()}B` : 'B');
  while (n >= 1024 && unit < UNITS.length - 1) {
    n /= 1024;
    unit++;
  }
  return `${Number.isInteger(n) ? n : Number(n.toFixed(1))} ${UNITS[unit] ?? 'B'}`;
}
