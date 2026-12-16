// Vacation mode's rules, the same for the companion, the channels service and the hub: the settings it is kept in, the
// marker every message sent for the person starts with, which Slack messages are in its scope, and when it is on. No Zod,
// so the web app imports it.

export const VACATION_ON = 'vacation';
export const VACATION_UNTIL = 'vacation_until';
export const VACATION_NOTE = 'vacation_note';
// The places the owner turned off (it answers in every other: direct messages, and each channel the companion is in, now
// or later).
export const VACATION_OFF = 'vacation_off';
// The team channels (Slack channel ids): a top-level post there is in scope whoever it names, as a post to the team.
export const VACATION_CHANNELS = 'vacation_channels';
// Who outside the dev team handles what, with their Slack ids: free text the agent reads when it hands a team post on.
export const VACATION_ROUTES = 'vacation_routes';
export const VACATION_ROUTES_MAX = 2000;
// The time of day (HH:MM, the owner's zone) the daily digest goes out.
export const VACATION_DIGEST_TIME = 'vacation_digest_time';
export const DEFAULT_DIGEST_TIME = '20:00';
// The allow-list an earlier release kept instead; read once by the upgrade into VACATION_OFF, then removed.
export const VACATION_PLACES = 'vacation_places';
export const VACATION_KEYS: readonly string[] = [
  VACATION_ON,
  VACATION_UNTIL,
  VACATION_NOTE,
  VACATION_OFF,
  VACATION_DIGEST_TIME,
];

// A place in the list: this one stands for direct messages and group messages, any other is a channel's id.
export const PLACE_DMS = 'dms';

// The exclusions an earlier allow-list comes to: direct messages unless it had them, and each channel the companion is in
// that it did not have.
export function exclusionsFrom(allowed: readonly string[], memberChannels: readonly string[]): string[] {
  const off = allowed.includes(PLACE_DMS) ? [] : [PLACE_DMS];
  return [...off, ...memberChannels.filter((id) => !allowed.includes(id))];
}

// What to add when the owner's Slack user token is missing (the switch says it, so does the refusal).
export const VACATION_TOKEN_NOTE =
  'Add your Slack user token to the Slack channel (OAuth & Permissions → User OAuth Token), with the search:read scope' +
  ' (reinstall the app from its manifest to get it).';

// A task started by vacation mode says so in its audit's `via` (a stored column, so a restart keeps it).
export const VACATION_VIA = 'vacation mode';

// What the activity list and the companion's events call each step.
export const VACATION_EVENTS = {
  seen: 'vacation_seen', // a message in scope was noticed
  skipped: 'vacation_skipped', // ... and not answered (why in its detail)
  sent: 'vacation_sent', // a reply went out for the person
  holding: 'vacation_holding', // a matter only the person can answer: a holding reply went, and they were asked
  failed: 'vacation_failed', // a reply could not go out
  reviews: 'vacation_reviews', // an author asked to stop or pause the companion's reviews of their pull requests: handed to the reviews, no reply drafted
  digest: 'vacation_digest',
} as const;
export const VACATION_EVENT_KINDS: readonly string[] = Object.values(VACATION_EVENTS);

// At most one automatic reply per conversation in this long.
export const VACATION_REPLY_GAP_MS = 30 * 60_000;
// A sender's later message joins the case whose reply went within this long; after it, it is a new topic and a new case.
export const VACATION_FOLLOW_UP_MS = 24 * 60 * 60_000;
// The longest reply that goes out for the person.
export const VACATION_AUTO_MAX_CHARS = 1500;

// Every draft gets one quick check (the quick tier) before it goes. Clean: it goes. Flagged: the person is asked. Only when
// the check is unsure does the deep tier decide, once, as the tiebreaker.
// A check the agent could not make (it is away, a failed call) is made again after this long, this many times; then the
// person is asked. A usage limit is not counted: it waits for the reset and carries on.
export const VACATION_REVIEW_RETRY_MS = 15_000;
export const VACATION_REVIEW_TRIES = 8;
// How long after a limit's reset the check is made again.
export const VACATION_AFTER_RESET_MS = 60_000;
// When a limit names no reset, the check is made again after this long.
export const VACATION_UNKNOWN_RESET_MS = 15 * 60_000;
// Timely: a trivial message is answered in about this long, any other reply in about the second.
export const VACATION_TRIVIAL_TARGET_MS = 30_000;
export const VACATION_REPLY_TARGET_MS = 2 * 60_000;
// The most one history search may take: the draft goes ahead without what it did not find in time.
export const VACATION_SEARCH_MS = 8_000;

// The marker every reply sent for the person starts with. It is posted by the companion (its name is the poster's), the
// person's first name comes from data; the emoji is the one fixed part.
export const VACATION_MARKER = '🌿';

export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? '';
}

// The line every reply starts with: on whose behalf it is written.
export function markerLine(person: string): string {
  return `${VACATION_MARKER} On ${firstName(person) || person}'s behalf while they're away:`;
}

// The text as it is posted: the marker, then what the companion wrote.
export function marked(person: string, text: string): string {
  return `${markerLine(person)}\n${text.trim()}`;
}

export function hasMarker(text: string): boolean {
  return text.startsWith(`${VACATION_MARKER} `);
}

export interface Vacation {
  on: boolean;
  until: number | null; // epoch ms the mode ends at; null: until turned off
  day: string; // the day the owner is back (2026-12-20) when the end is saved as one: the mode ends as it starts; '' otherwise
  note: string;
  off: string[]; // PLACE_DMS and channel ids the owner turned off
  channels: string[]; // the team channels: a top-level post there is a post to the team
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

// Whether the text is a real calendar day (2026-12-20).
export function isDay(text: string): boolean {
  if (!DAY.test(text)) return false;
  const [y = 0, m = 1, d = 1] = text.split('-').map(Number);
  const at = new Date(Date.UTC(y, m - 1, d));
  return at.getUTCFullYear() === y && at.getUTCMonth() === m - 1 && at.getUTCDate() === d;
}

// A saved end as epoch ms; null when none or unreadable. A day ("2026-12-20", what the hub saves) is the day the owner is
// back: the mode ends when it starts in `zone`, the owner's. An exact time ("2026-12-20T23:59:59+03:00", or epoch ms as
// text, what an earlier release saved) is that moment.
export function untilOf(value: unknown, zone = 'UTC'): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  if (DAY.test(text)) return isDay(text) ? startOfDay(text, zone) : null;
  const at = /^\d{10,}$/.test(text) ? Number(text) : Date.parse(text);
  return Number.isFinite(at) ? at : null;
}

const idsOf = (list: unknown): string[] =>
  Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string' && p !== '') : [];

export function vacationOf(
  on: unknown,
  until: unknown,
  note: unknown,
  off: unknown = [],
  zone = 'UTC',
  channels: unknown = [],
): Vacation {
  const saved = typeof until === 'string' ? until.trim() : '';
  return {
    on: on === true,
    until: untilOf(until, zone),
    day: isDay(saved) ? saved : '',
    note: typeof note === 'string' ? note.trim() : '',
    off: idsOf(off),
    channels: idsOf(channels),
  };
}

// Whether the mode is in force at `now`: switched on, and not past its end.
export function vacationActive(v: Vacation, now: number): boolean {
  return v.on && (v.until === null || now < v.until);
}

// What Slack's message event is, for vacation mode: the kind it is in scope as, or null when it is out of scope.
// dm: a direct message to the person; group: a group DM that has them in it; mention: a channel message that names them;
// thread: a reply in a channel thread the person started or wrote in, that is addressed to them (it names nobody else).
// team: a top-level post in one of the team channels, whoever it names (one that names the person is a mention).
// bot: a message to the companion itself (a tag of it, or a direct message to it) from someone who may not give it work.
// Never: bots, the person themselves, edits and other service messages, and a channel message that only hit @channel,
// @here or @everyone (it holds no mention of the person) outside the team channels.
export type Scope = 'dm' | 'group' | 'mention' | 'team' | 'thread' | 'bot';

export interface Seen {
  channelType: string;
  user: string;
  owner: string;
  text: string;
  bot: boolean;
  subtype: string;
  inThread: boolean; // a reply in a thread the person is part of (started, or wrote in)
  toBot?: boolean; // it tags the companion, or is in the companion's own direct message
  teamPost?: boolean; // a top-level post (not a thread reply) in one of the team channels
}

const PLAIN_SUBTYPES = new Set(['', 'thread_broadcast', 'file_share']);
const NAMES_SOMEONE = /<@[UW][A-Z0-9_]+>/;

export function scopeOf(m: Seen): Scope | null {
  if (m.bot || !m.user || !m.owner || m.user === m.owner || !PLAIN_SUBTYPES.has(m.subtype)) return null;
  if (m.toBot) return ['im', 'mpim', 'channel', 'group'].includes(m.channelType) ? 'bot' : null;
  if (m.channelType === 'im') return 'dm';
  if (m.channelType === 'mpim') return 'group';
  if (m.channelType !== 'channel' && m.channelType !== 'group') return null;
  if (m.text.includes(`<@${m.owner}>`)) return 'mention';
  if (m.teamPost) return 'team';
  // a reply that names somebody else is for them, not for the person
  return m.inThread && !NAMES_SOMEONE.test(m.text) ? 'thread' : null;
}

// Whether the place this message came from is one the person left on: everything is, but what they turned off. Direct and
// group messages are one choice, each channel is its own; a channel the companion joins later is on until they turn it
// off. A message to the companion itself is in every place it can see: the choice limits only what is addressed to the
// person.
export function inPlaces(v: Vacation, scope: Scope, channel: string): boolean {
  if (scope === 'bot') return true;
  return !v.off.includes(scope === 'mention' || scope === 'team' || scope === 'thread' ? channel : PLACE_DMS);
}

// What each scope is called in a line of the activity list.
export const SCOPE_WORDS: Record<Scope, string> = {
  dm: 'a direct message',
  group: 'a group message',
  mention: 'a mention',
  team: 'a post to the team',
  thread: 'a reply in their thread',
  bot: 'a message to the companion',
};

// Where a message in a private chat was written, in the words of its scope: a direct message (Slack's D ids), else a group
// message. The first card and every later card about the sender say it the same way.
export const privateChatWords = (channel: string): string => SCOPE_WORDS[channel.startsWith('D') ? 'dm' : 'group'];

// --- the check of a draft -------------------------------------------------------------------------------------------------

export interface Check {
  // clean: it goes; fix: the agent can repair it alone and gets it back; owner: only the person can decide it; unsure: the
  // deep tier decides among the three
  verdict: 'clean' | 'fix' | 'owner' | 'unsure';
  why: string;
}

// A check's answer: one JSON object somewhere in its words. null when there is none or it says nothing usable.
export function parseCheck(answer: string): Check | null {
  const open = answer.indexOf('{');
  const close = answer.lastIndexOf('}');
  if (open < 0 || close <= open) return null;
  let value: unknown;
  try {
    value = JSON.parse(answer.slice(open, close + 1));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const verdict = v['verdict'];
  if (verdict !== 'clean' && verdict !== 'fix' && verdict !== 'owner' && verdict !== 'unsure') return null;
  return { verdict, why: typeof v['why'] === 'string' ? v['why'].trim().slice(0, 500) : '' };
}

// What goes at once when the matter is the person's to answer: it says they are away and that it was passed to them, and
// nothing of what was asked or drafted. `until` is a day ("Dec 20") or ''.
export function holdingText(person: string, until: string): string {
  const name = firstName(person) || person;
  return `${name} is away${until ? ` until ${until}` : ''}. I've passed this to them and they'll get back to you.`;
}

// What goes at once when the reply itself will take longer (the agent is out of usage until a reset): the reply follows.
export function waitingText(person: string, until: string): string {
  const name = firstName(person) || person;
  return `${name} is away${until ? ` until ${until}` : ''}. A reply is on its way and may take a little longer than usual.`;
}

// What the code finds wrong with a reply's text whatever the check said ([] when nothing): it is long, or it points at
// another conversation (a reference to one could carry its content over).
export function textProblems(text: string): string[] {
  const found: string[] = [];
  if (text.length > VACATION_AUTO_MAX_CHARS) found.push('it is long');
  if (/<#[CG][A-Z0-9]+|slack\.com\/archives\//i.test(text)) found.push('it points at another conversation');
  return found;
}

// --- the cheap first look: only a message that asks nothing is answered without the full process -------------------------

// Messages from one person in one conversation are answered once. A message waits only while more are arriving: the
// conversation is handled VACATION_SETTLE_MS after its last message, and never later than VACATION_BATCH_MAX_MS after its first.
export const VACATION_SETTLE_MS = 10_000;
export const VACATION_BATCH_MAX_MS = 45_000;
// A batch that so far is only a greeting or the person's name waits this long after its last message for the real one, and
// never longer than VACATION_GREETING_MAX_MS after its first.
export const VACATION_GREETING_WAIT_MS = 90_000;
export const VACATION_GREETING_MAX_MS = 5 * 60_000;

// Whether a conversation collected from `first` to `last` (epoch ms) is ready to be handled at `now`. `greeting`: so far it
// asks nothing (greetingOnly).
export function batchReady(first: number, last: number, now: number, greeting = false): boolean {
  if (greeting) return now - last >= VACATION_GREETING_WAIT_MS || now - first >= VACATION_GREETING_MAX_MS;
  return now - last >= VACATION_SETTLE_MS || now - first >= VACATION_BATCH_MAX_MS;
}

const GREETING_WORDS = new Set([
  'hi',
  'hii',
  'hiii',
  'hello',
  'helo',
  'hey',
  'heya',
  'hiya',
  'yo',
  'sup',
  'hola',
  'salam',
  'salaam',
  'salamu',
  'assalam',
  'assalamu',
  'assalamualaikum',
  'alaikum',
  'alaykum',
  'aleikum',
  'peace',
  'marhaba',
  'ahlan',
  'morning',
  'afternoon',
  'evening',
  'good',
  'greetings',
  'ping',
]);
// "you there", "are you around", "r u free": a greeting that asks nothing of the person.
const ARE_YOU_THERE = /\b(?:(?:are|r)\s+)?(?:you|u|ya)\s+(?:there|here|around|free|online|available)\b/gu;

// Whether every message is only a greeting word, the person's first name or both ("Sam", "hi", "salam", "hey Sam",
// "you there?"), with punctuation or emoji: nothing in it asks for anything yet. No model is asked.
export function greetingOnly(texts: readonly string[], ownerFirstName: string): boolean {
  const name = ownerFirstName.trim().toLowerCase();
  const said = texts.map((t) => t.trim()).filter(Boolean);
  if (!said.length) return false;
  return said.every((text) => {
    const words = text
      .toLowerCase()
      .replace(/<@[uw][a-z0-9_]+>/g, ' ')
      .replace(ARE_YOU_THERE, ' ')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter(Boolean);
    return words.length <= 5 && words.every((w) => GREETING_WORDS.has(w) || w === name);
  });
}

export interface Triage {
  trivial: boolean; // a greeting, thanks, an FYI or "are you around?": nothing in it asks the person for anything
  why: string;
}

// What is assumed when the first look gave nothing usable: the full process.
export const TRIAGE_UNKNOWN: Triage = { trivial: false, why: 'the first look gave no verdict' };

// The first look's answer: one JSON object somewhere in its words; null when there is none or it says nothing usable.
export function parseTriage(answer: string): Triage | null {
  const open = answer.indexOf('{');
  const close = answer.lastIndexOf('}');
  if (open < 0 || close <= open) return null;
  let value: unknown;
  try {
    value = JSON.parse(answer.slice(open, close + 1));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v['trivial'] !== 'boolean') return null;
  return { trivial: v['trivial'], why: typeof v['why'] === 'string' ? v['why'].trim().slice(0, 300) : '' };
}

// The whole reply to a trivial message, from a template: the person is away and will see it, and their own note. Nothing
// is said on their behalf.
export function awayText(person: string, until: string, note: string): string {
  const name = firstName(person) || person;
  return `${name} is away${until ? ` until ${until}` : ''} and will see this when back.${note ? ` ${note.trim()}` : ''}`;
}

// --- the team: what the companion watches and nudges while the person is away -------------------------------------------

export const VACATION_TEAM = 'vacation_team';
export const VACATION_MATTERS = 'vacation_matters';
export const VACATION_TEAM_KEYS: readonly string[] = [
  VACATION_TEAM,
  VACATION_MATTERS,
  VACATION_CHANNELS,
  VACATION_ROUTES,
];

// The longest goals text, in characters.
export const VACATION_MATTERS_MAX = 2000;
// How long a teammate's snooze lasts when they reply "snooze".
export const SNOOZE_DAYS = 3;
// The hard limits on nudging (built in, not settings): one message to a teammate in their local day, and the same
// reminder not again for these days.
export const NUDGES_PER_DAY = 1;
export const NUDGE_REPEAT_DAYS = 3;
export const NUDGE_MAX_CHARS = 1200;
// The one thing a nudge may be about without the person's instructions covering it: it is never held for lacking them.
export const NUDGE_URGENT = ['ci_main', 'blocker'] as const;
export type Urgent = (typeof NUDGE_URGENT)[number];

// What the team's activity is called in the companion's events.
export const TEAM_EVENTS = {
  nudged: 'vacation_team_nudged', // a teammate was reminded of something
  held: 'vacation_team_held', // a nudge the rules held back (why in its detail)
  report: 'vacation_team_report', // a run's account of the team's progress, for the digest
  run: 'vacation_team_run', // the team was looked at
  snoozed: 'vacation_team_snoozed', // a teammate asked for quiet
  note: 'vacation_team_note', // the person replied to the digest: a note kept next to their goals
  cleared: 'vacation_team_notes_cleared', // the notes were dropped (vacation mode ended or started anew)
} as const;
export const TEAM_EVENT_KINDS: readonly string[] = Object.values(TEAM_EVENTS);

// A task started by the team watch says so in its audit's `via`; so does the one that writes the daily digest.
export const VACATION_TEAM_VIA = 'vacation team';
export const VACATION_DIGEST_VIA = 'vacation digest';
// A teammate's reply to a reminder of the team watch starts a case in the owner's DM; it says so in its audit's `via`.
export const REMINDER_REPLY_VIA = 'a reply to a reminder';

// The lines with each told once: two looks reporting the same thing in other case or punctuation are one.
export function uniqueLines(lines: readonly string[]): string[] {
  const seen = new Set<string>();
  return lines.filter((line) => {
    const k = line.toLowerCase().replace(/\W+/g, ' ').trim();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// The most notes kept, and the longest one: a note is a line of guidance, not a document.
export const NOTES_MAX = 20;
export const NOTE_MAX_CHARS = 500;

export const TEAM_RUN_GAP_MS = 4 * 3_600_000;
export const TEAM_KEEP_DAYS = 30;

const int = (v: unknown, lo: number, hi: number, fallback: number): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
  return Number.isInteger(n) && n >= lo && n <= hi ? n : fallback;
};

export function validZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    return Boolean(new Intl.DateTimeFormat('en-US', { timeZone: tz }));
  } catch {
    return false;
  }
}

export interface Local {
  day: string; // 2026-12-14, the date in the zone
  hour: number;
  minute: number;
  weekday: number; // 0 Sunday to 6 Saturday
}

// The date, hour, minute and weekday at `at` in the zone.
export function localOf(at: number, tz: string): Local {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: validZone(tz) ? tz : 'UTC',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  }).formatToParts(new Date(at));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  return {
    day: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
    weekday,
  };
}

const HOUR_MS = 3_600_000;
const offsets = new Map<string, Intl.DateTimeFormat>();

// The zone's offset from UTC at `at`, in ms.
function offsetAt(at: number, tz: string): number {
  let format = offsets.get(tz);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    offsets.set(tz, format);
  }
  const parts = format.formatToParts(new Date(at));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  const shown = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return shown - Math.floor(at / 1000) * 1000;
}

// The first moment of a day ("2026-12-20") in the zone, as epoch ms. A day whose midnight a clock change skips starts at
// the change.
export function startOfDay(day: string, tz: string): number {
  const zone = validZone(tz) ? tz : 'UTC';
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  const utc = Date.UTC(y, m - 1, d);
  // the zone's offset just before and just after the day's start: one of them is the one that holds at it
  const candidates = [utc - offsetAt(utc - 14 * HOUR_MS, zone), utc - offsetAt(utc + 12 * HOUR_MS, zone)];
  const first = candidates.find((c) => localOf(c, zone).day === day && localOf(c - 1000, zone).day < day);
  return first ?? utc - offsetAt(utc, zone);
}

// What a day is called in a line of text, "Dec 20" or with its weekday and year, "Sun, Dec 20, 2026" (the day itself, in no
// zone).
export function dayWord(day: string, full = false): string {
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    ...(full ? { weekday: 'short', year: 'numeric' } : {}),
  });
}

// The day an earlier release's saved end ("the last second of the day" in the zone) comes to as the day the owner is back:
// the next one. null for any other moment, which stays what it was saved as.
export function backOnFrom(until: number, zone: string): string | null {
  const next = localOf(until + 1000, zone).day;
  return startOfDay(next, zone) === until + 1000 ? next : null;
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const isTime = (text: string): boolean => TIME.test(text);

// The time of day a digest goes out: the saved HH:MM, else the default.
export function digestTimeOf(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return isTime(text) ? text : DEFAULT_DIGEST_TIME;
}

// Whether it is at or past the digest time on the zone's clock.
export function digestTimePassed(now: number, tz: string, time: string): boolean {
  const [h = 0, m = 0] = digestTimeOf(time).split(':').map(Number);
  const l = localOf(now, tz);
  return l.hour * 60 + l.minute >= h * 60 + m;
}

// Whether today's digest is due: the digest time has come and no digest was counted for today (`lastDay`, the day of the
// last one, or '').
export function digestDue(lastDay: string, now: number, tz: string, time: string): boolean {
  return localOf(now, tz).day > lastDay && digestTimePassed(now, tz, time);
}

// Zones whose week is Sunday to Thursday (Friday and Saturday are the weekend); everywhere else it is Monday to Friday.
const SUN_THU_ZONES: ReadonlySet<string> = new Set([
  'Asia/Riyadh',
  'Asia/Kuwait',
  'Asia/Qatar',
  'Asia/Bahrain',
  'Asia/Muscat',
  'Asia/Baghdad',
  'Asia/Aden',
  'Asia/Amman',
  'Asia/Jerusalem',
  'Asia/Tel_Aviv',
  'Asia/Gaza',
  'Asia/Hebron',
  'Asia/Damascus',
  'Asia/Dhaka',
  'Africa/Cairo',
  'Africa/Algiers',
  'Africa/Tripoli',
  'Africa/Khartoum',
]);

// The days of the week (0 Sunday to 6 Saturday) that are a weekend in the zone.
export const weekendOf = (tz: string): readonly number[] => (SUN_THU_ZONES.has(tz) ? [5, 6] : [0, 6]);

export const DEFAULT_FROM = 9;
export const DEFAULT_TO = 18;
// The activity times the watch keeps per teammate, and how many it needs before it trusts them over the default hours.
export const ACTIVITY_KEEP = 200;
export const ACTIVITY_MIN = 8;

export interface Hours {
  from: number; // the hour the teammate's working day starts
  to: number; // the hour it ends
}

// A teammate's working hours in their zone, from when they were seen active (a push, an update, a review): the span of
// the middle 80% of those hours, kept within 5 to 12 for the start and 15 to 22 for the end. Without enough sightings, or
// when they are not a day's span, 9 to 18.
export function hoursOf(activity: readonly number[], tz: string): Hours {
  if (activity.length < ACTIVITY_MIN) return { from: DEFAULT_FROM, to: DEFAULT_TO };
  const hours = activity.map((at) => localOf(at, tz).hour).sort((a, b) => a - b);
  const first = hours[Math.floor(hours.length * 0.1)] ?? DEFAULT_FROM;
  const last = hours[Math.ceil(hours.length * 0.9) - 1] ?? DEFAULT_TO - 1;
  const from = Math.min(12, Math.max(5, first));
  const to = Math.min(22, Math.max(15, last + 1));
  return to - from >= 6 ? { from, to } : { from: DEFAULT_FROM, to: DEFAULT_TO };
}

// Whether `at` is a working day and hour for a teammate in their zone with the hours their activity shows.
export function working(tz: string, activity: readonly number[], at: number): boolean {
  const l = localOf(at, tz);
  if (weekendOf(tz).includes(l.weekday)) return false;
  const h = hoursOf(activity, tz);
  return l.hour >= h.from && l.hour < h.to;
}

// What a teammate was told, for the rules that keep it from being too much: when each reminder went, the nudges of each
// day, when they asked for quiet until, and what is known of them (their zone and when they were seen active).
export interface TeamLedger {
  sent: Record<string, number>; // reminder key -> epoch ms it was sent
  days: Record<string, Record<string, number>>; // teammate -> local day -> nudges sent
  snoozed: Record<string, number>; // teammate -> epoch ms they asked for quiet until
  zones: Record<string, string>; // teammate -> their IANA timezone
  activity: Record<string, number[]>; // teammate -> epoch ms they were seen active, oldest first
}

export const emptyLedger = (): TeamLedger => ({ sent: {}, days: {}, snoozed: {}, zones: {}, activity: {} });

// A teammate seen active at these times (kept: the newest ACTIVITY_KEEP, each once).
export function seenActive(l: TeamLedger, who: string, times: readonly number[]): void {
  const all = new Set([...(l.activity[who] ?? []), ...times.filter((t) => Number.isFinite(t) && t > 0)]);
  l.activity[who] = [...all].sort((a, b) => a - b).slice(-ACTIVITY_KEEP);
}

// The zone to judge a teammate's day by: their own when known, else the fallback (the companion's).
export const zoneOf = (l: TeamLedger, who: string, fallback: string): string => {
  const own = l.zones[who];
  return validZone(own) ? own : validZone(fallback) ? fallback : 'UTC';
};

export interface NudgeAsk {
  to: string; // the teammate's id
  keys: readonly string[]; // what it reminds of, one stable key each (e.g. "pr:acme/app#12:review")
  matters: string; // which of the person's instructions it is about ('' if none)
  urgent: string; // '', or one of NUDGE_URGENT
}

// What a reminder's words are held against: the person's private notes (kept in reply to a digest) and the names of the
// team (id -> name), to tell the notes that are about another teammate.
export interface NudgeContent {
  text: string;
  notes: readonly string[];
  names: Readonly<Record<string, string>>;
}

export const NOTE_SPAN = 8; // words of a note a reminder may not repeat verbatim
export const NOTE_ABOUT_SPAN = 4; // the same for a note that names another teammate than the one reminded
const MIN_NOTE_SPAN = 4; // a note shorter than this is never matched on its few words

const wordsOf = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// Where `phrase` occurs whole in `words` (consecutive words).
function hasRun(words: readonly string[], phrase: readonly string[]): boolean {
  if (!phrase.length) return false;
  const first = phrase[0];
  for (let i = 0; i + phrase.length <= words.length; i++) {
    if (words[i] === first && phrase.every((w, j) => words[i + j] === w)) return true;
  }
  return false;
}

// Why a reminder's text repeats a private note ('' when it does not): a verbatim run of NOTE_SPAN words of a note (the
// whole note when it is shorter, from MIN_NOTE_SPAN words), or NOTE_ABOUT_SPAN of a note that names another teammate.
export function noteQuoted(to: string, c: NudgeContent): string {
  const said = wordsOf(c.text);
  const others = Object.entries(c.names)
    .filter(([id]) => id !== to)
    .flatMap(([, name]) => wordsOf(name).filter((w) => w.length >= 2));
  for (const note of c.notes) {
    const words = wordsOf(note);
    if (words.length < MIN_NOTE_SPAN) continue;
    const about = others.some((n) => words.includes(n));
    const span = Math.min(about ? NOTE_ABOUT_SPAN : NOTE_SPAN, words.length);
    for (let i = 0; i + span <= words.length; i++) {
      if (hasRun(said, words.slice(i, i + span))) {
        return about
          ? 'it repeats a private note about another teammate'
          : 'it repeats a note you kept for your digest';
      }
    }
  }
  return '';
}

// Why a nudge may not go now ('' when it may). The agent's own reasons are never enough: these are built-in limits, the
// same for everyone: one message to a teammate in their local day, only in their working hours, the same reminder not
// again for NUDGE_REPEAT_DAYS, nothing while they asked for quiet, and never the person's private notes. `content`: the
// words it would carry, held against those notes.
export function nudgeRefusal(
  l: TeamLedger,
  ask: NudgeAsk,
  members: readonly string[],
  instructions: string,
  now: number,
  fallbackZone: string,
  content?: NudgeContent,
): string {
  if (!members.includes(ask.to)) return 'that person is not on the team';
  if (!ask.keys.length) return 'it names nothing to remind of';
  const quoted = content ? noteQuoted(ask.to, content) : '';
  if (quoted) return quoted;
  if (ask.urgent !== '' && !(NUDGE_URGENT as readonly string[]).includes(ask.urgent)) return 'unknown urgency';
  const urgent = ask.urgent !== '';
  if (!instructions.trim() && !urgent) return 'you have not said what matters, and it is not urgent';
  if (!urgent && !ask.matters.trim()) return 'it is not about anything you said matters';
  const until = l.snoozed[ask.to] ?? 0;
  if (until > now) return 'they asked for quiet';
  const tz = zoneOf(l, ask.to, fallbackZone);
  if (!working(tz, l.activity[ask.to] ?? [], now)) return 'outside their working hours';
  const day = localOf(now, tz).day;
  if ((l.days[ask.to]?.[day] ?? 0) >= NUDGES_PER_DAY) return 'already nudged today';
  const gap = NUDGE_REPEAT_DAYS * 86_400_000;
  const again = ask.keys.find((k) => now - (l.sent[`${ask.to} ${k}`] ?? 0) < gap);
  if (again) return `${again} was sent lately`;
  return '';
}

// A nudge went: counted for its day and its reminders.
export function nudgeSent(l: TeamLedger, ask: NudgeAsk, now: number, fallbackZone: string): void {
  const day = localOf(now, zoneOf(l, ask.to, fallbackZone)).day;
  l.days[ask.to] ??= {};
  const mine = l.days[ask.to] ?? {};
  mine[day] = (mine[day] ?? 0) + 1;
  for (const k of ask.keys) l.sent[`${ask.to} ${k}`] = now;
}

// What is not worth keeping any more (older than TEAM_KEEP_DAYS, or a snooze that is over).
export function trimLedger(l: TeamLedger, now: number): void {
  const old = now - TEAM_KEEP_DAYS * 86_400_000;
  for (const [k, at] of Object.entries(l.sent)) if (at < old) delete l.sent[k];
  for (const [who, days] of Object.entries(l.days)) {
    for (const d of Object.keys(days)) if (Date.parse(d) < old) delete days[d];
    if (!Object.keys(days).length) delete l.days[who];
  }
  for (const [who, until] of Object.entries(l.snoozed)) if (until < now) delete l.snoozed[who];
  for (const [who, times] of Object.entries(l.activity)) {
    const recent = times.filter((t) => t >= old);
    if (recent.length) l.activity[who] = recent;
    else delete l.activity[who];
  }
}

// A teammate's reply that asks for quiet: "snooze", "snooze 5 days", "stop", "pause" → how many days, else null.
export function snoozeDays(text: string): number | null {
  const t = text
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, '');
  const m = /^(?:please\s+)?(snooze|pause|stop|mute|quiet)(?:\s+(?:for\s+)?(\d{1,2})\s*(?:d|days?)?)?$/.exec(t);
  if (!m) return null;
  return m[2] ? int(m[2], 1, 30, SNOOZE_DAYS) : SNOOZE_DAYS;
}

// The last line of a nudge: how to make it stop.
export function nudgeFooter(): string {
  return `_Reply "snooze" to pause these for ${SNOOZE_DAYS} days._`;
}

// A nudge as it is posted: who it is on behalf of, what it says, how to stop it.
export function nudgeText(person: string, text: string): string {
  return `${VACATION_MARKER} On ${firstName(person) || person}'s behalf while they're away:\n${text.trim()}\n\n${nudgeFooter()}`;
}

// What a person's team member is missing for the watch to see their work (the hub shows each as a chip).
export type Missing = 'github' | 'linear';
