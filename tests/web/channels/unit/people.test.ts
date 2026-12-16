import { describe, expect, it, test } from 'vitest';
import type { PersonApp, PersonRow, Suggestion } from '@agentlab/core/hub-people';
import {
  ambiguousNote,
  appNames,
  commonLink,
  filterPeople,
  filterSuggestions,
  howLine,
  identityLine,
  LINK_SENTENCES,
  LINK_WORDS,
  markName,
  maskPhone,
  openLabel,
  REASON_WORDS,
  sortPeople,
} from '@/features/channels/utils/people';

const NO_BREAK = String.fromCodePoint(0xa0);

// Every person here is made up.
const app = (appId: string, name: string, more: Partial<PersonApp> = {}): PersonApp => ({
  channel: `c-${appId}`,
  app: appId,
  id: name,
  name,
  handle: '',
  phone: '',
  url: '',
  link: '',
  lastMs: 0,
  gone: false,
  ...more,
});
const person = (id: string, name: string, apps: PersonApp[]): PersonRow => ({ id, name, apps });

const rami = person('p1', 'Rami Haddad', [
  app('slack', 'Rami Haddad', { link: 'phone', handle: 'rami' }),
  app('whatsapp', 'Ram gym', { link: 'phone', phone: '+49 170 0000001' }),
]);
const lena = person('p2', 'Lena Park', [
  app('slack', 'Lena Park', { link: 'name' }),
  app('telegram', 'Lena', { link: 'name' }),
]);
const kai = person('p3', 'Kai Berg', [app('whatsapp', 'Kai Berg')]);
const all = [rami, lena, kai];
const names = (list: PersonRow[]) => list.map((p) => p.name);

test('a person is found by a name of theirs on any app, a handle, a number or an app, ignoring case', () => {
  expect(names(filterPeople(all, ''))).toEqual(['Rami Haddad', 'Lena Park', 'Kai Berg']);
  expect(names(filterPeople(all, 'RAM gym'))).toEqual(['Rami Haddad']);
  expect(names(filterPeople(all, '@rami'.slice(1)))).toEqual(['Rami Haddad']);
  expect(names(filterPeople(all, '170 0000001'))).toEqual(['Rami Haddad']);
  expect(names(filterPeople(all, 'telegram'))).toEqual(['Lena Park']);
  expect(names(filterPeople(all, 'whatsapp'))).toEqual(['Rami Haddad', 'Kai Berg']);
  expect(names(filterPeople(all, 'nobody'))).toEqual([]);
});

test('a number is matched by its digits, and only from three of them', () => {
  expect(names(filterPeople(all, '+49-170-0000001'))).toEqual(['Rami Haddad']);
  expect(names(filterPeople(all, '49'))).toEqual([]);
});

test('a suggestion is found by either person', () => {
  const s: Suggestion = { key: 'p3:p2', a: kai, b: lena, reason: 'partial' };
  expect(filterSuggestions([s], 'lena')).toEqual([s]);
  expect(filterSuggestions([s], 'kai')).toEqual([s]);
  expect(filterSuggestions([s], 'rami')).toEqual([]);
});

test('a person’s apps are each named once, in order', () => {
  expect(appNames(rami)).toEqual(['Slack', 'WhatsApp']);
  expect(appNames(person('p9', 'X', [app('slack', 'a'), app('slack', 'b')]))).toEqual(['Slack']);
});

test('how sure a person is one: the weakest link, nothing for one app', () => {
  expect(howLine(rami)).toBe('Same phone number');
  expect(howLine(lena)).toBe('Same name');
  expect(howLine(kai)).toBe('');
  const mixed = person('p8', 'Mixed', [app('slack', 'a', { link: 'phone' }), app('telegram', 'b', { link: 'name' })]);
  expect(howLine(mixed)).toBe('Same name');
  const email = person('p6', 'Mail', [app('slack', 'a', { link: 'email' }), app('telegram', 'b', { link: 'email' })]);
  expect(howLine(email)).toBe('Same email');
  const owner = person('p7', 'Owner', [app('slack', 'a', { link: 'owner' }), app('telegram', 'b', { link: 'owner' })]);
  expect(howLine(owner)).toBe('Linked by you');
});

test('how most of a person’s apps were joined is said once; a tie goes to the weaker way', () => {
  expect(commonLink(rami)).toBe('phone');
  expect(commonLink(kai)).toBe('');
  const three = person('p5', 'Three', [
    app('slack', 'a', { link: 'phone' }),
    app('whatsapp', 'b', { link: 'phone' }),
    app('telegram', 'c', { link: 'name' }),
  ]);
  expect(commonLink(three)).toBe('phone');
  const tie = person('p4', 'Tie', [app('slack', 'a', { link: 'phone' }), app('telegram', 'b', { link: 'name' })]);
  expect(commonLink(tie)).toBe('name');
  expect(LINK_SENTENCES.phone).toBe('Linked by the same phone number');
});

test('every way two apps are joined has plain words', () => {
  expect(LINK_WORDS).toEqual({
    '': '',
    phone: 'Same phone number',
    email: 'Same email',
    name: 'Same name',
    owner: 'Linked by you',
  });
});

test('an identity is told apart by its app and handle, or its number with the middle hidden', () => {
  expect(identityLine(app('slack', 'Rami Haddad', { handle: 'rami' }))).toBe('Slack · @rami');
  expect(identityLine(app('whatsapp', 'Ram gym', { phone: '+49 170 0000001' }))).toBe(
    `WhatsApp · +49${NO_BREAK}•••${NO_BREAK}001`,
  );
  expect(identityLine(app('telegram', 'Lena'))).toBe('Telegram');
  expect(maskPhone('12')).toBe('');
});

test('the link that opens a person in their app says whom and where', () => {
  expect(openLabel(app('slack', 'Rami Haddad'))).toBe('Open Rami Haddad in Slack');
  expect(openLabel(app('whatsapp', 'Ram gym'))).toBe('Open Ram gym in WhatsApp');
});

test('names shared on one app are said in the right number', () => {
  expect(ambiguousNote(1)).toMatch(/^1 name is shared by more than one person on one app\. It is never joined/);
  expect(ambiguousNote(3)).toMatch(/^3 names are shared by more than one person on one app\. They are never joined/);
});

describe('a long list', () => {
  const NOW = Date.UTC(2026, 11, 10);
  const DAY = 86_400_000;
  const first = ['Aya', 'Bader', 'Cem', 'Dina', 'Eli', 'Farah', 'Gus', 'Hana', 'Ivo', 'Jun'];
  const last = ['Alder', 'Birch', 'Cedar', 'Dune', 'Elm', 'Fern', 'Glen', 'Heath', 'Iris', 'Juniper'];
  // 2,500 made-up people: most on one app, every 50th on two, every 70th talked with lately
  const many = Array.from({ length: 2500 }, (_, i) => {
    const name = `${first[i % 10]} ${last[Math.floor(i / 10) % 10]} ${i}`;
    const apps = [app('whatsapp', name, { phone: `+4915100${String(i).padStart(5, '0')}` })];
    if (i % 50 === 0) apps.push(app('slack', name, { link: 'name', handle: `h${i}` }));
    if (i % 70 === 0) apps[0] = { ...apps[0]!, lastMs: NOW - (i % 7) * DAY };
    return person(`p${i}`, name, apps);
  });

  it('the latest talk comes first, then the rest by name', () => {
    const sorted = sortPeople(many);
    expect(sorted).toHaveLength(2500);
    const talked = many.filter((p) => p.apps.some((a) => a.lastMs > 0)).length;
    const lastTalks = sorted.slice(0, talked).map((p) => Math.max(...p.apps.map((a) => a.lastMs)));
    expect(lastTalks.every((t) => t > 0)).toBe(true);
    expect(lastTalks).toEqual(lastTalks.toSorted((a, b) => b - a));
    const rest = sorted.slice(talked).map((p) => p.name.toLowerCase());
    expect(rest).toEqual(rest.toSorted((a, b) => a.localeCompare(b)));
  });

  it('a talk long ago still comes before no talk at all', () => {
    const old = person('old', 'Zed Old', [app('whatsapp', 'Zed Old', { lastMs: NOW - 90 * DAY })]);
    expect(sortPeople([kai, old]).map((p) => p.name)).toEqual(['Zed Old', 'Kai Berg']);
  });

  it('a name that is a number or says nobody knows them never floats above the named', () => {
    const number = person('n1', '+49 170 000 000 1', [app('whatsapp', '+49 170 000 000 1')]);
    const nobody = person('n2', 'Unknown WhatsApp contact', [app('whatsapp', 'Unknown WhatsApp contact')]);
    expect(sortPeople([number, nobody, kai, lena]).map((p) => p.name)).toEqual([
      'Kai Berg',
      'Lena Park',
      '+49 170 000 000 1',
      'Unknown WhatsApp contact',
    ]);
  });

  it('searching it finds who is asked for, and the number only from three digits', () => {
    expect(filterPeople(many, 'aya alder 0')).toHaveLength(1);
    expect(filterPeople(many, '+49 151 00 02499').map((p) => p.id)).toEqual(['p2499']);
    expect(filterPeople(many, 'slack')).toHaveLength(50);
    expect(filterPeople(many, '')).toHaveLength(2500);
  });
});

test('every reason a suggestion is made has words', () => {
  expect(Object.keys(REASON_WORDS).toSorted()).toEqual(['answered-on', 'differs', 'partial', 'sent-on']);
});

test('a number or an unknown contact has no initial to draw, a named person has', () => {
  expect(markName('Rami Haddad')).toBe('Rami Haddad');
  expect(markName('+49 170 000 000 1')).toBe('');
  expect(markName('Unknown WhatsApp contact')).toBe('');
});
