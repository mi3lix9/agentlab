// What the hub shows of vacation mode: the switch (an admin sees only that it is on) and the activity list.
import { TEAM_EVENTS, VACATION_EVENTS } from '@agentlab/core/vacation-rules';
import { TeamRow, VacationInfo, VacationRow } from '@agentlab/core/hub-companions';
import type { Field } from '@agentlab/platform/companion/tables';
import { expect, test } from 'bun:test';
import type { EventRow } from '#backend/src/features/companions/utils/companion-db.ts';
import {
  keptNotes,
  teamRows,
  vacationCounts,
  vacationInfo,
  vacationRows,
} from '#backend/src/features/companions/utils/vacation.ts';
import type { AppLink, Setting } from '#backend/src/features/companions/utils/view.ts';

const field = (key: string, type: Field['type']): Field => ({
  key,
  label: key,
  help: '',
  type,
  default: null,
  group: 'vacation',
});
const settings = (values: Record<string, unknown>): Setting[] =>
  [
    'vacation',
    'vacation_until',
    'vacation_note',
    'vacation_off',
    'vacation_channels',
    'vacation_routes',
    'vacation_digest_time',
  ].map((k) => [
    field(k, k === 'vacation' ? 'bool' : k === 'vacation_off' || k === 'vacation_channels' ? 'places' : 'text'),
    values[k],
  ]);
const slack = (features: string[]): AppLink[] =>
  [{ id: 'slack', name: 'Slack', features: features.map((key) => ({ key })) }] as unknown as AppLink[];

const END = Date.now() + 86_400_000;

test('a companion with no vacation setting shows none', () => {
  expect(vacationInfo([], slack(['errands']), true, 'UTC')).toBeUndefined();
});

test('the owner sees the switch, the end, the note, the places turned off, the digest time and whether it can be turned on', () => {
  const values = {
    vacation: true,
    vacation_until: new Date(END).toISOString(),
    vacation_note: 'Back Monday',
    vacation_off: ['dms', 'C1'],
  };
  const info = VacationInfo.parse(vacationInfo(settings(values), slack(['errands']), true, 'UTC'));
  expect(info).toEqual({
    on: true,
    until: END,
    day: '', // an exact time an earlier release saved has no day
    note: 'Back Monday',
    off: ['dms', 'C1'],
    digestTime: '20:00',
    can: true,
    why: '',
    team: [],
    matters: '',
    channels: [],
    routes: '',
  });
});

test('the owner sees the team channels and who handles what', () => {
  const values = {
    vacation: true,
    vacation_channels: ['C1', 'C2'],
    vacation_routes: 'Sam (<@U0000000001>): operations',
  };
  const info = VacationInfo.parse(vacationInfo(settings(values), slack(['errands']), true, 'UTC'));
  expect(info.channels).toEqual(['C1', 'C2']);
  expect(info.routes).toBe('Sam (<@U0000000001>): operations');
  // an admin sees only that it is on
  const other = VacationInfo.parse(vacationInfo(settings(values), slack(['errands']), false, 'UTC'));
  expect(other.channels).toBeUndefined();
  expect(other.routes).toBeUndefined();
});

test('a saved day is the day they are back: it ends at 12 am that day in their zone, and the digest time is the saved one', () => {
  const values = { vacation: true, vacation_until: '2099-12-20', vacation_digest_time: '07:30' };
  const info = VacationInfo.parse(vacationInfo(settings(values), slack(['errands']), true, 'Asia/Dubai'));
  expect(info.day).toBe('2099-12-20');
  expect(info.until).toBe(Date.parse('2099-12-19T20:00:00Z')); // 00:00 on the 20th in Dubai (UTC+4)
  expect(info.digestTime).toBe('07:30');
  expect(info.on).toBe(true);
});

test('without the Slack user token it cannot be turned on, and says what to add', () => {
  const info = VacationInfo.parse(vacationInfo(settings({ vacation: false }), slack([]), true, 'UTC'));
  expect(info.can).toBe(false);
  expect(info.why).toContain('user token');
  expect(info.why).toContain('search:read');
});

test('an admin sees only that it is on, never the note or the places', () => {
  const values = { vacation: true, vacation_note: 'Back Monday', vacation_off: ['dms'] };
  const info = VacationInfo.parse(vacationInfo(settings(values), slack(['errands']), false, 'UTC'));
  expect(info).toEqual({ on: true, until: null, day: '' });
});

test('an end date that passed is off', () => {
  const values = { vacation: true, vacation_until: new Date(Date.now() - 1000).toISOString() };
  expect(VacationInfo.parse(vacationInfo(settings(values), slack(['errands']), false, 'UTC')).on).toBe(false);
});

test('a day that is today is already over: the mode ends when it starts', () => {
  const today = new Date().toISOString().slice(0, 10);
  const values = { vacation: true, vacation_until: today };
  expect(VacationInfo.parse(vacationInfo(settings(values), slack(['errands']), false, 'UTC')).on).toBe(false);
});

const ev = (at: number, kind: string, task: string | null, detail: unknown, to = 'Alex'): EventRow => ({
  at,
  kind,
  title: kind,
  task,
  to,
  detail: typeof detail === 'string' ? detail : JSON.stringify(detail),
  ok: true,
});
const CAME = {
  who: 'Alex',
  scope: 'dm',
  where: 'in a direct message',
  asked: 'Are you around?',
  link: 'https://x.slack.com/archives/D1/p1',
};

test('each message is one row, with the status its newest event gives, newest first', () => {
  // newest first, as the board holds them
  const rows = vacationRows([
    ev(900, VACATION_EVENTS.skipped, null, { ...CAME, why: 'outside the places you chose' }, 'Jo'),
    ev(500, VACATION_EVENTS.sent, 'k1', 'Back Monday.'),
    ev(400, VACATION_EVENTS.holding, 'k2', { text: 'Sam is away. I have noted this.', why: 'a commitment' }),
    ev(300, VACATION_EVENTS.seen, 'k2', CAME),
    ev(200, VACATION_EVENTS.seen, 'k1', CAME),
    ev(100, 'sent', 'k3', 'not vacation mode'),
    ev(90, VACATION_EVENTS.digest, null, 'digest'),
  ]).map((r) => VacationRow.parse(r));
  expect(rows.map((r) => [r.task, r.status])).toEqual([
    ['', 'left'],
    ['k1', 'sent'],
    ['k2', 'holding'],
  ]);
  const [left, sent, holding] = rows;
  expect(left?.note).toBe('outside the places you chose');
  expect([sent?.who, sent?.where, sent?.asked, sent?.said]).toEqual([
    'Alex',
    'in a direct message',
    'Are you around?',
    'Back Monday.',
  ]);
  expect([holding?.said, holding?.note]).toEqual(['Sam is away. I have noted this.', 'a commitment']);
  expect(vacationCounts(rows)).toEqual({ working: 0, sent: 1, holding: 1, failed: 0, left: 1 });
});

test('a list with nothing in it is empty', () => {
  expect(vacationRows([])).toEqual([]);
  expect(vacationCounts([])).toEqual({ working: 0, sent: 0, holding: 0, failed: 0, left: 0 });
});

test("the owner's notes are listed as rows, and the kept ones are those since the notes were last cleared", () => {
  const events = [
    ev(500, TEAM_EVENTS.note, null, { text: 'Payments first' }, ''),
    ev(400, TEAM_EVENTS.cleared, null, '', ''),
    ev(300, TEAM_EVENTS.note, null, { text: 'from the earlier stay' }, ''),
    ev(600, TEAM_EVENTS.note, null, { text: 'Skip the docs' }, ''),
  ];
  expect(keptNotes(events)).toEqual(['Payments first', 'Skip the docs']);
  const rows = teamRows(events).map((r) => TeamRow.parse(r));
  expect(rows.map((r) => [r.kind, r.text])).toEqual([
    ['note', 'Skip the docs'],
    ['note', 'Payments first'],
    ['note', 'from the earlier stay'],
  ]);
  expect(keptNotes([])).toEqual([]);
});
