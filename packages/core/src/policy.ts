// Where a notice to the owner goes, and which routing rules apply to a piece of work: pure decisions, made by the
// companion and dry-run by the hub with this same code. Imports only core's json. An answer is never a notice: it goes back
// where it was asked.
//
// A destination is 'origin' (where the work started: the case's private thread, the task's own thread, or the owner's
// DM in that app), 'home' (the app the owner made home), or an app id. A rule is when (a Match) and then (an Action);
// for each kind of action the first enabled rule that matches decides, and a notify rule beats the kind's preference.
import { isRecord } from './json.ts';

export const KINDS = ['approval', 'question', 'finished', 'failed', 'review'] as const;
export type NoticeKind = (typeof KINDS)[number];
export const WORKS = ['task', 'review', 'errand', 'post', 'poll'] as const;
export type Work = (typeof WORKS)[number];
export const FROMS = ['owner', 'person', 'access'] as const; // you, someone else, anyone you gave access (you included)
export type From = (typeof FROMS)[number];
export const DOS = ['notify', 'instructions', 'approval', 'post'] as const;
export type Do = (typeof DOS)[number];
export const ORIGIN = 'origin';
export const HOME = 'home';
export const MAX_TEXT = 4000; // characters of instructions
export const MAX_RULES = 50;

// A piece of work as the rules read it.
export interface WorkEvent {
  origin: string; // the app it came in on ('': from the hub)
  work: Work;
  by: 'owner' | 'person';
  access: boolean; // the person who asked has access (the owner always has)
  project: string;
  text: string;
}

// When a rule applies: every part given must match; none given matches everything.
export interface Match {
  came_in_on?: string;
  work?: Work[];
  by?: From;
  project?: string; // a folder prefix
  words?: string[]; // any of them, case-insensitive
}

export interface Action {
  do: Do;
  to?: string; // notify: an app id or 'home'
  text?: string; // instructions
  channel?: string; // post: the channel a turn's result is offered to
}

export interface Rule {
  id: string;
  position: number;
  enabled: boolean;
  match: Match;
  action: Action;
  note: string;
}

export interface Destination {
  to: string; // 'origin' or an app id
  why: string;
}

const MATCH_KEYS = new Set(['came_in_on', 'work', 'by', 'project', 'words']);

function includes<T extends string>(list: readonly T[], v: unknown): v is T {
  return typeof v === 'string' && (list as readonly string[]).includes(v);
}

// Each kind's destination: 'origin', 'home' or one of `apps`; a kind unset or set to an app it no longer runs reads as
// 'origin'.
export function prefs(raw: Readonly<Record<string, string>>, apps: Iterable<string>): Record<NoticeKind, string> {
  const allowed = new Set([ORIGIN, HOME, ...apps]);
  const out = {} as Record<NoticeKind, string>;
  for (const k of KINDS) {
    const v = raw[k];
    out[k] = v !== undefined && allowed.has(v) ? v : ORIGIN;
  }
  return out;
}

function strings(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  return v.filter((s): s is string => typeof s === 'string' && s.trim() !== '').map((s) => s.trim());
}

// A stored or submitted rule, checked: [the rule, []] or [null, why it was refused].
export function rule(raw: Readonly<Record<string, unknown>>, apps: readonly string[]): [Rule | null, string[]] {
  const why: string[] = [];
  const m = raw['match'];
  const a = raw['action'];
  if (!isRecord(m) || !isRecord(a)) return [null, ['a rule needs a match and an action']];
  const match: Match = {};
  for (const key of Object.keys(m)) {
    if (!MATCH_KEYS.has(key)) why.push(`unknown match part '${key}'`);
  }
  if ('came_in_on' in m) {
    const app = m['came_in_on'];
    if (typeof app === 'string' && apps.includes(app)) match.came_in_on = app;
    else why.push('it came in on an app it does not run');
  }
  if ('work' in m) {
    const work = strings(m['work']);
    if (work?.length && work.every((w) => includes(WORKS, w))) match.work = WORKS.filter((w) => work.includes(w));
    else why.push(`kind of work must be some of ${WORKS.join(', ')}`);
  }
  if ('by' in m) {
    const by = m['by'];
    if (includes(FROMS, by)) match.by = by;
    else why.push('from must be owner, person or access');
  }
  if ('project' in m) {
    const project = m['project'];
    if (typeof project === 'string' && project.trim()) match.project = project.trim();
    else why.push('the project folder is empty');
  }
  if ('words' in m) {
    const words = strings(m['words']);
    if (words?.length) match.words = words;
    else why.push('words needs at least one word');
  }
  const doing = a['do'];
  let action: Action | null = null;
  if (doing === 'notify') {
    const to = a['to'];
    if (to === HOME || (typeof to === 'string' && apps.includes(to))) action = { do: 'notify', to };
    else why.push('notices go home or to an app it runs');
  } else if (doing === 'instructions') {
    const text = a['text'];
    if (typeof text !== 'string' || !text.trim()) why.push('the instructions are empty');
    else if (text.length > MAX_TEXT) why.push(`the instructions are longer than ${MAX_TEXT} characters`);
    else action = { do: 'instructions', text: text.trim() };
  } else if (doing === 'approval') {
    action = { do: 'approval' };
  } else if (doing === 'post') {
    const channel = a['channel'];
    if (typeof channel === 'string' && /^-?[\w-]{1,64}$/.test(channel.trim())) {
      action = { do: 'post', channel: channel.trim() };
    } else why.push('a post needs a channel');
  } else {
    why.push(`then must be one of ${DOS.join(', ')}`);
  }
  const note = raw['note'] ?? '';
  if (typeof note !== 'string' || note.length > 200) why.push('the note is not text of at most 200 characters');
  const id = raw['id'];
  const position = raw['position'] ?? 0;
  if (typeof id !== 'string' || !/^[0-9a-f]{1,32}$/.test(id)) why.push('its id is not hex');
  if (typeof position !== 'number' || !Number.isInteger(position)) why.push('its position is not a number');
  if (why.length || !action || typeof id !== 'string' || typeof position !== 'number' || typeof note !== 'string') {
    return [null, why];
  }
  return [{ id, position, enabled: raw['enabled'] !== false, match, action, note: note.trim() }, []];
}

// Does every part of `match` hold for this work?
export function matches(event: WorkEvent, match: Match): boolean {
  if (match.came_in_on !== undefined && event.origin !== match.came_in_on) return false;
  if (match.work !== undefined && !match.work.includes(event.work)) return false;
  if (match.by !== undefined && !(match.by === 'access' ? event.access : event.by === match.by)) return false;
  if (match.project !== undefined && !event.project.startsWith(match.project)) return false;
  const text = event.text.toLowerCase();
  return match.words === undefined || match.words.some((w) => text.includes(w.toLowerCase()));
}

// The first enabled rule, by position, that matches and has action `doing`.
export function first(event: WorkEvent, rules: Iterable<Rule>, doing: Do): Rule | null {
  const ordered = [...rules].sort((x, y) => x.position - y.position);
  return ordered.find((r) => r.enabled && r.action.do === doing && matches(event, r.match)) ?? null;
}

export function named(r: Rule): string {
  return r.note ? `rule "${r.note}"` : `rule ${r.position + 1}`;
}

// Where a notice of this kind about this work goes: the first notify rule that matches, else the kind's preference,
// 'home' read as the home app. A destination in the app the work came from is the origin; one that can't be reached
// falls back to home, else to the origin. Work from the hub has no origin: its origin is home.
export function decide(
  kind: NoticeKind,
  event: WorkEvent,
  rules: Iterable<Rule>,
  kinds: Readonly<Record<string, string>>,
  home: string,
  reachable: readonly string[],
): Destination {
  const origin = event.origin || home;
  const r = first(event, rules, 'notify');
  const want = r ? (r.action.to ?? ORIGIN) : (kinds[kind] ?? ORIGIN);
  const why = r ? named(r) : `kind ${kind}`;
  const to = want === HOME ? home : want === ORIGIN ? origin : want;
  if (to === origin) return { to: ORIGIN, why };
  if (reachable.includes(to)) return { to, why };
  const fallback = reachable.includes(home) ? home : origin;
  return { to: fallback === origin ? ORIGIN : fallback, why: `fallback: ${to} is not reachable` };
}
