import { expect, test } from 'bun:test';
import {
  ACTIVITY_MIN,
  NUDGE_URGENT,
  emptyLedger,
  hoursOf,
  localOf,
  nudgeFooter,
  nudgeRefusal,
  nudgeSent,
  nudgeText,
  seenActive,
  snoozeDays,
  trimLedger,
  weekendOf,
  working,
  zoneOf,
  type NudgeAsk,
} from '@agentlab/core/vacation-rules';

const MON_10 = Date.parse('2026-12-14T10:00:00Z'); // a Monday
const SAT_10 = Date.parse('2026-12-19T10:00:00Z');
const DAY = 86_400_000;
const HOUR = 3_600_000;
const ask = (over: Partial<NudgeAsk> = {}): NudgeAsk => ({
  to: 'U_ALI',
  keys: ['pr:a/b#1:review'],
  matters: 'the release',
  urgent: '',
  ...over,
});
const refusal = (a: NudgeAsk, over: { at?: number; matters?: string; members?: string[] } = {}, l = emptyLedger()) =>
  nudgeRefusal(l, a, over.members ?? ['U_ALI'], over.matters ?? 'The release must not slip', over.at ?? MON_10, 'UTC');
// activity of one teammate: `n` days of pushes at the given local hours
const pushes = (hoursUtc: number[], days = 5, from = Date.parse('2026-12-07T00:00:00Z')): number[] =>
  Array.from({ length: days }, (_, d) => hoursUtc.map((h) => from + d * DAY + h * HOUR)).flat();

test('the local day, hour, minute and weekday follow the timezone', () => {
  expect(localOf(MON_10, 'UTC')).toEqual({ day: '2026-12-14', hour: 10, minute: 0, weekday: 1 });
  expect(localOf(Date.parse('2026-12-14T23:30:00Z'), 'Asia/Tokyo')).toEqual({
    day: '2026-12-15',
    hour: 8,
    minute: 30,
    weekday: 2,
  });
  expect(localOf(Date.parse('2026-12-14T00:00:00Z'), 'nope').hour).toBe(0);
});

test('the weekend follows the zone: Friday and Saturday in the Gulf, Saturday and Sunday elsewhere', () => {
  expect(weekendOf('Asia/Riyadh')).toEqual([5, 6]);
  expect(weekendOf('Africa/Cairo')).toEqual([5, 6]);
  expect(weekendOf('Europe/Berlin')).toEqual([0, 6]);
  expect(weekendOf('UTC')).toEqual([0, 6]);
  const fri = Date.parse('2026-12-18T10:00:00+03:00');
  const sun = Date.parse('2026-12-20T10:00:00+03:00');
  expect(working('Asia/Riyadh', [], fri)).toBe(false);
  expect(working('Asia/Riyadh', [], sun)).toBe(true);
  expect(working('Europe/Berlin', [], Date.parse('2026-12-18T10:00:00+01:00'))).toBe(true);
  expect(working('Europe/Berlin', [], Date.parse('2026-12-20T10:00:00+01:00'))).toBe(false);
});

test('without enough activity the working hours are 9 to 18 in their zone', () => {
  expect(hoursOf([], 'UTC')).toEqual({ from: 9, to: 18 });
  expect(hoursOf(pushes([14], 1), 'UTC')).toEqual({ from: 9, to: 18 });
  expect(working('UTC', [], MON_10)).toBe(true);
  expect(working('UTC', [], Date.parse('2026-12-14T08:59:00Z'))).toBe(false);
  expect(working('UTC', [], Date.parse('2026-12-14T17:59:00Z'))).toBe(true);
  expect(working('UTC', [], Date.parse('2026-12-14T18:00:00Z'))).toBe(false);
  // 10:00 in Berlin is 09:00 UTC
  expect(working('Europe/Berlin', [], Date.parse('2026-12-14T08:30:00Z'))).toBe(true);
  expect(working('Europe/Berlin', [], Date.parse('2026-12-14T07:30:00Z'))).toBe(false);
});

test('the hours a teammate is seen active in are their working hours, within bounds', () => {
  const early = pushes([6, 7, 9, 11, 13, 15]);
  expect(early.length).toBeGreaterThanOrEqual(ACTIVITY_MIN);
  expect(hoursOf(early, 'UTC')).toEqual({ from: 6, to: 16 });
  // activity in another zone is read in that zone
  expect(hoursOf(early, 'Europe/Berlin')).toEqual({ from: 7, to: 17 });
  // a late starter works late
  expect(hoursOf(pushes([12, 13, 15, 17, 19, 20]), 'UTC')).toEqual({ from: 12, to: 21 });
  // the start never goes before 5 or after 12, the end never before 15 or after 22
  expect(hoursOf(pushes([1, 2, 3, 4, 5, 6]), 'UTC')).toEqual({ from: 5, to: 15 });
  expect(hoursOf(pushes([22, 23, 22, 23, 22, 23]), 'UTC')).toEqual({ from: 12, to: 22 });
  // a span shorter than six hours is not a day: the default
  expect(hoursOf(pushes([10, 11, 12, 13, 10, 11]), 'UTC')).toEqual({ from: 9, to: 18 });
});

test('working hours follow what a teammate does, a nudge at 8 is outside a 10 to 19 day', () => {
  const l = emptyLedger();
  l.zones['U_ALI'] = 'UTC';
  seenActive(l, 'U_ALI', pushes([10, 11, 13, 15, 17, 18]));
  expect(refusal(ask(), { at: Date.parse('2026-12-14T09:00:00Z') }, l)).toBe('outside their working hours');
  expect(refusal(ask(), { at: Date.parse('2026-12-14T11:00:00Z') }, l)).toBe('');
  expect(refusal(ask(), { at: Date.parse('2026-12-14T19:30:00Z') }, l)).toBe('outside their working hours');
});

test('a teammate is judged in their own zone, the fallback only when it is not known', () => {
  const l = emptyLedger();
  expect(zoneOf(l, 'U_ALI', 'Europe/Berlin')).toBe('Europe/Berlin');
  expect(zoneOf(l, 'U_ALI', 'nope')).toBe('UTC');
  l.zones['U_ALI'] = 'Asia/Tokyo';
  expect(zoneOf(l, 'U_ALI', 'Europe/Berlin')).toBe('Asia/Tokyo');
  // 10:00 UTC is 19:00 in Tokyo: the day is over there, with the fallback of UTC it would not be
  expect(refusal(ask(), {}, l)).toBe('outside their working hours');
  expect(refusal(ask(), { at: Date.parse('2026-12-14T02:00:00Z') }, l)).toBe('');
});

test('seen active keeps each time once, oldest first, the newest 200', () => {
  const l = emptyLedger();
  seenActive(l, 'U_ALI', [3, 1, 2, 2, Number.NaN, -5, 0]);
  expect(l.activity['U_ALI']).toEqual([1, 2, 3]);
  seenActive(
    l,
    'U_ALI',
    Array.from({ length: 300 }, (_, i) => 1000 + i),
  );
  expect(l.activity['U_ALI']).toHaveLength(200);
  expect(l.activity['U_ALI']?.at(-1)).toBe(1299);
});

test('a nudge that serves the goals goes', () => {
  expect(refusal(ask())).toBe('');
});

test('without goals only the urgent kinds go; with them, only what they cover', () => {
  expect(refusal(ask(), { matters: '' })).toContain('not said what matters');
  for (const urgent of NUDGE_URGENT) expect(refusal(ask({ urgent, matters: '' }), { matters: '' })).toBe('');
  expect(refusal(ask({ matters: '' }))).toContain('not about anything you said');
  expect(refusal(ask({ matters: '', urgent: 'ci_main' }))).toBe('');
  expect(refusal(ask({ urgent: 'whatever' }))).toBe('unknown urgency');
});

test('only the team, only something to say', () => {
  expect(refusal(ask({ to: 'U_OTHER' }))).toBe('that person is not on the team');
  expect(refusal(ask({ keys: [] }))).toContain('names nothing');
});

test('outside working hours and on a weekend nothing goes, urgent or not', () => {
  expect(refusal(ask(), { at: Date.parse('2026-12-14T20:00:00Z') })).toBe('outside their working hours');
  expect(refusal(ask(), { at: SAT_10 })).toBe('outside their working hours');
  expect(refusal(ask({ urgent: 'blocker' }), { at: SAT_10 })).toBe('outside their working hours');
});

test('at most one nudge a person a day, in their local day, urgent or not', () => {
  const l = emptyLedger();
  nudgeSent(l, ask({ keys: ['a'] }), MON_10, 'UTC');
  expect(refusal(ask({ keys: ['b'] }), { at: MON_10 + HOUR }, l)).toBe('already nudged today');
  expect(refusal(ask({ keys: ['b'], urgent: 'ci_main' }), { at: MON_10 + HOUR }, l)).toBe('already nudged today');
  // the next day it may
  expect(refusal(ask({ keys: ['b'] }), { at: MON_10 + DAY }, l)).toBe('');
  // another person is not counted
  expect(nudgeRefusal(l, ask({ to: 'U_BO', keys: ['b'] }), ['U_ALI', 'U_BO'], 'x', MON_10, 'UTC')).toBe('');
});

test("the day counted is the teammate's own local day", () => {
  const l = emptyLedger();
  l.zones['U_ALI'] = 'Europe/Berlin';
  // 09:30 and 17:30 in Berlin on a Monday are one day there (08:30 and 16:30 UTC)
  nudgeSent(l, ask({ keys: ['a'] }), Date.parse('2026-12-14T08:30:00Z'), 'UTC');
  expect(refusal(ask({ keys: ['b'] }), { at: Date.parse('2026-12-14T16:30:00Z') }, l)).toBe('already nudged today');
  expect(refusal(ask({ keys: ['b'] }), { at: Date.parse('2026-12-15T08:30:00Z') }, l)).toBe('');
});

test('the same reminder is not sent again for 3 days, and is after', () => {
  const l = emptyLedger();
  nudgeSent(l, ask(), MON_10, 'UTC');
  const tuesday = MON_10 + DAY;
  expect(refusal(ask(), { at: tuesday }, l)).toContain('was sent lately');
  expect(refusal(ask({ keys: ['pr:a/b#1:review', 'other'] }), { at: tuesday }, l)).toContain('pr:a/b#1:review');
  expect(refusal(ask({ keys: ['new'] }), { at: tuesday }, l)).toBe('');
  expect(refusal(ask(), { at: MON_10 + 4 * DAY }, l)).toBe(''); // Friday, past the 3 days
  // a different person with the same key is not held
  expect(nudgeRefusal(l, ask({ to: 'U_BO' }), ['U_BO'], 'x', tuesday, 'UTC')).toBe('');
});

test('a snooze holds everything for its days, urgent included', () => {
  const l = emptyLedger();
  l.snoozed['U_ALI'] = MON_10 + 3 * DAY;
  expect(refusal(ask(), {}, l)).toBe('they asked for quiet');
  expect(refusal(ask({ urgent: 'ci_main' }), {}, l)).toBe('they asked for quiet');
  expect(refusal(ask({ keys: ['new'] }), { at: MON_10 + 4 * DAY }, l)).toBe('');
});

test('the ledger forgets old reminders, days, snoozes and activity', () => {
  const l = emptyLedger();
  nudgeSent(l, ask(), MON_10 - 40 * DAY, 'UTC');
  nudgeSent(l, ask({ keys: ['fresh'] }), MON_10, 'UTC');
  l.snoozed['U_ALI'] = MON_10 - DAY;
  seenActive(l, 'U_ALI', [MON_10 - 40 * DAY, MON_10 - DAY]);
  seenActive(l, 'U_BO', [MON_10 - 50 * DAY]);
  trimLedger(l, MON_10);
  expect(Object.keys(l.sent)).toEqual(['U_ALI fresh']);
  expect(Object.keys(l.days['U_ALI'] ?? {})).toEqual(['2026-12-14']);
  expect(l.snoozed).toEqual({});
  expect(l.activity).toEqual({ U_ALI: [MON_10 - DAY] });
});

test('"snooze" and its forms ask for quiet; anything else does not', () => {
  expect(snoozeDays('snooze')).toBe(3);
  expect(snoozeDays('  Snooze. ')).toBe(3);
  expect(snoozeDays('please pause')).toBe(3);
  expect(snoozeDays('snooze for 5 days')).toBe(5);
  expect(snoozeDays('snooze 99')).toBe(3);
  expect(snoozeDays('stop')).toBe(3);
  expect(snoozeDays("I'll snooze the alarm and look at it tomorrow")).toBeNull();
  expect(snoozeDays('thanks, on it')).toBeNull();
});

const NAMES = { U_ALI: 'Ali', U_BO: 'Bo' };
const NOTES = [
  'Payments matter more than the docs this week, so let the docs slide',
  'Bo is struggling since the move, go easy on them',
  'Keep it light',
];
const quoting = (text: string, to = 'U_ALI'): string =>
  nudgeRefusal(emptyLedger(), ask({ to }), ['U_ALI', 'U_BO'], 'The release', MON_10, 'UTC', {
    text,
    notes: NOTES,
    names: NAMES,
  });

test("a nudge repeating eight words of the person's private notes is refused, in any case and punctuation", () => {
  expect(quoting('Payments matter more than the docs this week, please review')).toBe(
    'it repeats a note you kept for your digest',
  );
  expect(quoting('PAYMENTS: matter more than the DOCS... this week')).toBe(
    'it repeats a note you kept for your digest',
  );
  // seven words of it are no quote
  expect(quoting('Payments matter more than the docs this, please review')).toBe('');
});

test('a note that names another teammate is refused on four words, and not when it is that teammate who is reminded', () => {
  expect(quoting('FYI struggling since the move, so the PR may be late')).toBe(
    'it repeats a private note about another teammate',
  );
  expect(quoting('FYI struggling since the move, so the PR may be late', 'U_BO')).toBe('');
  expect(quoting('You are struggling, so the PR may be late')).toBe(''); // three words are not a quote
});

test('a note of a few words is never matched, and a nudge with none of the notes goes', () => {
  expect(quoting('Keep it light, please review the PR')).toBe('');
  expect(quoting('Your PR waits for review (pr:a/b#1:review)')).toBe('');
});

test('a nudge is marked as written on the persons behalf and says how to stop', () => {
  const text = nudgeText('Sam Rivers', 'PR #1 waits for review.');
  expect(text.startsWith("🌿 On Sam's behalf while they're away:\n")).toBe(true);
  expect(text).toContain('PR #1 waits for review.');
  expect(text.endsWith(nudgeFooter())).toBe(true);
  expect(nudgeFooter()).toContain('snooze');
  expect(nudgeFooter()).toContain('3 days');
});
