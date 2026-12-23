// The people list: each channel's address book into identities, the matcher's answer kept stable, the owner's choices
// kept as facts, and whom a name means (and on which app) for a task. Every person here is made up.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Channel } from '@agentlab/core/channels';
import type { AddressEntry } from '@agentlab/platform/chat';
import type { PeopleList } from '#backend/src/features/channels/index.ts';
import { PERSON_REF } from '#backend/src/features/channels/index.ts';
import { openMemory, reposOf, type Memory } from '#tests/backend/support/channels/db.ts';

const SLACK = 'home-slack';
const WHATSAPP = 'home-whatsapp';
const TELEGRAM = 'home-telegram';
const leafy = {
  companion: 'leafy',
  name: 'Leafy',
  default: true,
  triggers: [],
  access: [],
  hooks: null,
  bare_ids: false,
};
const CHANNELS: Channel[] = [
  { id: SLACK, app: 'slack', owner: 'sam', label: 'Work', attach: [leafy] },
  { id: WHATSAPP, app: 'whatsapp', owner: 'sam', label: 'Phone', attach: [] },
  { id: TELEGRAM, app: 'telegram', owner: 'sam', label: 'Bot', attach: [] },
];

function entry(id: string, name: string, more: Partial<AddressEntry> = {}): AddressEntry {
  return { id, name, phone: '', email: '', handle: '', aliases: [], ...more };
}
const wa = (digits: string, name: string, more: Partial<AddressEntry> = {}) =>
  entry(`${digits}@s.whatsapp.net`, name, { phone: `+${digits}`, ...more });

let memory: Memory;
let list: PeopleList;
let repos: ReturnType<typeof reposOf>;
let clock = 1_000;

beforeEach(() => {
  memory = openMemory();
  repos = reposOf(memory.db);
  repos.channels.sync(CHANNELS, Date.now()); // what applying the cluster's channels writes: all of them, as a list
  list = repos.people;
  clock = 1_000;
});
afterEach(() => {
  memory.close();
});

const at = () => (clock += 10);
const sync = (channel: string, book: AddressEntry[]) => list.sync(channel, book, at());
// everyone the apps list, whether they matter to the companions or not
const page = () => ({ ...list.page(), people: list.everyone() });
const personOf = (name: string) => {
  const found = page().people.find((p) => p.apps.some((a) => a.name === name));
  if (!found) throw new Error(`no ${name}`);
  return found;
};
const ask = (
  name: string,
  more: { own?: string; on?: 'slack' | 'whatsapp' | 'telegram'; prefer?: [string, string][] } = {},
) =>
  list.resolve({
    name,
    own: more.own ?? null,
    on: more.on ?? null,
    prefer: (more.prefer ?? []).map(([channel, id]) => ({ channel, id })),
  });

describe('reading the apps', () => {
  test('an address book becomes identities, each its own person until matched', () => {
    sync(SLACK, [entry('U1', 'Rami Haddad'), entry('U2', 'Lena Park')]);
    expect(page().people.map((p) => [p.name, p.apps.length])).toEqual([
      ['Lena Park', 1],
      ['Rami Haddad', 1],
    ]);
    expect(page().suggestions).toEqual([]);
  });

  test("each identity carries the address that opens it in its own app: Slack's by the workspace its channel reported", () => {
    list.workspace(SLACK, 'https://acme.slack.com/');
    sync(SLACK, [entry('U1', 'Rami Haddad', { phone: '+49 170 1234567' })]);
    sync(WHATSAPP, [wa('491701234567', 'Ram gym'), entry('998877@lid', 'Hidden')]);
    sync(TELEGRAM, [entry('77', 'Rami', { handle: 'rami_h' }), entry('78', 'Lena')]);
    const urls = page().people.flatMap((p) => p.apps.map((a) => [a.app, a.name, a.url]));
    expect(urls.toSorted((a, b) => `${a[0]}${a[1]}`.localeCompare(`${b[0]}${b[1]}`))).toEqual([
      ['slack', 'Rami Haddad', 'https://acme.slack.com/team/U1'],
      ['telegram', 'Lena', ''],
      ['telegram', 'Rami', 'https://t.me/rami_h'],
      ['whatsapp', 'Hidden', ''],
      ['whatsapp', 'Ram gym', 'https://wa.me/491701234567'],
    ]);
  });

  test('the same number across apps is one person, certain', () => {
    sync(SLACK, [entry('U1', 'Rami Haddad', { phone: '+49 170 1234567' })]);
    sync(WHATSAPP, [wa('491701234567', 'Ram gym')]);
    const [one] = page().people;
    expect(page().people).toHaveLength(1);
    expect(one?.apps.map((a) => [a.app, a.link])).toEqual([
      ['slack', 'phone'],
      ['whatsapp', 'phone'],
    ]);
    expect(one?.name).toBe('Rami Haddad'); // the fullest of their names
  });

  test('the same email across apps is one person, told apart from a phone match', () => {
    sync(SLACK, [entry('U1', 'Rami Haddad', { email: 'rami@example.test' })]);
    sync(TELEGRAM, [entry('7', 'Ram', { email: 'rami@example.test' })]);
    expect(page().people).toHaveLength(1);
    expect(page().people[0]?.apps.map((a) => [a.app, a.link])).toEqual([
      ['slack', 'email'],
      ['telegram', 'email'],
    ]);
  });

  test('an Arabic name and its Latin spelling are one person, auto, once each is alone in its app', () => {
    sync(SLACK, [entry('U1', 'Mohamed Al-Khalil'), entry('U2', 'Lena Park')]);
    sync(WHATSAPP, [wa('491700000001', 'محمد الخليل'), wa('491700000002', 'Lena')]);
    const p = personOf('محمد الخليل');
    expect(p.apps.map((a) => [a.app, a.link])).toEqual([
      ['slack', 'name'],
      ['whatsapp', 'name'],
    ]);
    // Lena and Lena Park are a suggestion, not a link (of people who matter)
    list.heard(SLACK, 'U2', 5_000);
    expect(page().suggestions.map((s) => [[s.a.name, s.b.name].toSorted(), s.reason])).toEqual([
      [['Lena', 'Lena Park'], 'partial'],
    ]);
  });

  test('twins never link: the name is counted as ambiguous', () => {
    sync(SLACK, [entry('U1', 'Omar Haddad'), entry('U2', 'Omar Haddad')]);
    sync(WHATSAPP, [wa('491700000003', 'Omar Haddad')]);
    expect(page().people).toHaveLength(3);
    expect(page().ambiguous).toBe(0); // no one of them matters yet
    list.heard(SLACK, 'U1', 5_000);
    expect(page().ambiguous).toBe(1);
  });

  test('a list that says nothing changes nothing; one that stops listing someone keeps them, not present', () => {
    sync(SLACK, [entry('U1', 'Rami Haddad'), entry('U2', 'Lena Park')]);
    expect(sync(SLACK, [])).toBe(false);
    expect(page().people).toHaveLength(2);
    sync(SLACK, [entry('U1', 'Rami Haddad')]);
    const lena = page().people.find((p) => p.name === 'Lena Park');
    expect(lena?.apps.map((a) => a.gone)).toEqual([true]);
    sync(SLACK, [entry('U1', 'Rami Haddad'), entry('U2', 'Lena Park')]);
    expect(
      page()
        .people.find((p) => p.name === 'Lena Park')
        ?.apps.map((a) => a.gone),
    ).toEqual([false]);
  });

  test('an unchanged list is no work, and a person keeps their id when others join them', () => {
    expect(sync(SLACK, [entry('U1', 'Rami Haddad')])).toBe(true);
    const before = personOf('Rami Haddad').id;
    expect(sync(SLACK, [entry('U1', 'Rami Haddad')])).toBe(false);
    sync(WHATSAPP, [wa('491700000004', 'Rami Haddad')]);
    expect(personOf('Rami Haddad').id).toBe(before);
    expect(page().people).toHaveLength(1);
  });

  test("a WhatsApp number's @lid twin is one identity that answers to both", () => {
    sync(WHATSAPP, [wa('491700000005', 'Sara Ahmed', { aliases: ['111@lid'] })]);
    list.heard(WHATSAPP, '111@lid', 5_000);
    expect(personOf('Sara Ahmed').apps[0]?.lastMs).toBe(5_000);
  });

  test('a number written without its country is read in the owner’s own country', () => {
    memory.db.$client.run(`update channels set app_owner = '491700000009@s.whatsapp.net' where id = '${WHATSAPP}'`);
    sync(SLACK, [entry('U1', 'Kai Berg', { phone: '0171 7654321' })]);
    sync(WHATSAPP, [wa('491717654321', 'K Berg')]);
    expect(page().people).toHaveLength(1);
    expect(personOf('Kai Berg').apps.map((a) => a.link)).toEqual(['name', 'name']);
  });
});

describe("the owner's choices are facts the matcher never overrides", () => {
  beforeEach(() => {
    sync(SLACK, [entry('U1', 'Rami Haddad')]);
    sync(WHATSAPP, [wa('491700000004', 'Rami Haddad')]);
    sync(TELEGRAM, [entry('7', 'Rami Haddad')]);
  });

  test('unlink takes one identity out, and no later sync links it back', () => {
    const rami = personOf('Rami Haddad');
    expect(rami.apps).toHaveLength(3);
    list.act({ do: 'unlink', channel: TELEGRAM, id: '7' }, at());
    expect(
      page()
        .people.map((p) => p.apps.length)
        .sort((a, b) => a - b),
    ).toEqual([1, 2]);
    // the book is read again, nothing changed: and with a change in it
    sync(TELEGRAM, [entry('7', 'Rami Haddad', { handle: 'rami' })]);
    sync(SLACK, [entry('U1', 'Rami Haddad'), entry('U2', 'Someone')]);
    expect(
      page()
        .people.map((p) => p.apps.length)
        .sort((a, b) => a - b),
    ).toEqual([1, 1, 2]);
    expect(page().suggestions).toEqual([]);
  });

  test('split makes every app its own person for good', () => {
    list.act({ do: 'split', person: personOf('Rami Haddad').id }, at());
    expect(page().people.map((p) => p.apps.length)).toEqual([1, 1, 1]);
    sync(WHATSAPP, [wa('491700000004', 'Rami Haddad', { handle: 'x' })]);
    expect(page().people).toHaveLength(3);
  });

  test('merge joins two people whatever their names, and the matcher keeps them joined', () => {
    sync(SLACK, [entry('U1', 'Rami Haddad'), entry('U3', 'Totally Different')]);
    const [a, b] = [personOf('Rami Haddad').id, personOf('Totally Different').id];
    list.act({ do: 'merge', a, b }, at());
    expect(page().people.find((p) => p.id === a || p.id === b)?.apps).toHaveLength(4);
    sync(SLACK, [entry('U1', 'Rami Haddad'), entry('U3', 'Totally Different', { handle: 'td' })]);
    expect(page().people).toHaveLength(1);
    expect(page().people[0]?.apps.some((x) => x.link === 'owner')).toBe(true);
  });

  test('a merge after an unlink is the owner changing their mind: it holds', () => {
    list.act({ do: 'unlink', channel: TELEGRAM, id: '7' }, at());
    const ids = page().people.map((p) => p.id);
    list.act({ do: 'merge', a: ids[0] as string, b: ids[1] as string }, at());
    expect(page().people).toHaveLength(1);
  });

  test('an act on a person who is gone is refused, not guessed', () => {
    expect(() => {
      list.act({ do: 'split', person: 'p000000000000' });
    }).toThrow('reload');
    expect(() => {
      list.act({ do: 'unlink', channel: SLACK, id: 'nope' });
    }).toThrow('reload');
    const id = personOf('Rami Haddad').id;
    expect(() => {
      list.act({ do: 'merge', a: id, b: id });
    }).toThrow('one person already');
  });
});

describe('suggestions', () => {
  beforeEach(() => {
    sync(SLACK, [entry('U1', 'Omar Hejazi')]);
    sync(WHATSAPP, [wa('491700000007', 'Omar')]);
    list.heard(SLACK, 'U1', 5_000); // a suggestion is for people who matter
  });

  test('a partial name is a suggestion, confirmed in one tap into one person', () => {
    const [s] = page().suggestions;
    expect(s?.reason).toBe('partial');
    list.act({ do: 'merge', a: s?.a.id as string, b: s?.b.id as string }, at());
    expect(page().suggestions).toEqual([]);
    expect(page().people).toHaveLength(1);
    expect(page().people[0]?.apps.map((a) => a.link)).toEqual(['owner', 'owner']);
  });

  test('turned down, it never comes back', () => {
    const [s] = page().suggestions;
    list.act({ do: 'dismiss', a: s?.a.id as string, b: s?.b.id as string }, at());
    sync(WHATSAPP, [wa('491700000007', 'Omar', { handle: 'o' })]);
    expect(page().suggestions).toEqual([]);
    expect(page().people).toHaveLength(2);
  });

  test('what was seen in use is a suggestion, with its reason; seen twice is one', () => {
    sync(SLACK, [entry('U1', 'Omar Hejazi'), entry('U2', 'Sara Khan')]);
    sync(WHATSAPP, [wa('491700000007', 'Omar'), wa('491700000008', 'Sally K')]);
    list.seen({ channel: SLACK, id: 'U2' }, { channel: WHATSAPP, id: '491700000008@s.whatsapp.net' }, 'sent-on', at());
    list.seen({ channel: WHATSAPP, id: '491700000008@s.whatsapp.net' }, { channel: SLACK, id: 'U2' }, 'sent-on', at());
    expect(
      page()
        .suggestions.map((s) => s.reason)
        .sort(),
    ).toEqual(['partial', 'sent-on']);
    // it survives the book being read again
    sync(SLACK, [entry('U1', 'Omar Hejazi'), entry('U2', 'Sara Khan', { handle: 'sk' })]);
    expect(
      page()
        .suggestions.map((s) => s.reason)
        .sort(),
    ).toEqual(['partial', 'sent-on']);
  });

  test('seen of people who are one, apart or unknown is ignored', () => {
    list.act({ do: 'dismiss', a: personOf('Omar Hejazi').id, b: personOf('Omar').id }, at());
    list.seen(
      { channel: SLACK, id: 'U1' },
      { channel: WHATSAPP, id: '491700000007@s.whatsapp.net' },
      'answered-on',
      at(),
    );
    list.seen({ channel: SLACK, id: 'U1' }, { channel: WHATSAPP, id: 'nobody' }, 'answered-on', at());
    expect(page().suggestions).toEqual([]);
  });
});

describe('whom a name means', () => {
  const OMAR_SLACK: [string, string] = [SLACK, 'U1'];
  const OMAR_WA = '491700000007@s.whatsapp.net';
  beforeEach(() => {
    sync(SLACK, [entry('U1', 'Omar Hejazi', { phone: '+49 170 0000007' }), entry('U2', 'Sara Khan')]);
    sync(WHATSAPP, [wa('491700000007', 'Omar H'), wa('491700000008', 'Sara Khan'), wa('491700000009', 'Alex Rivera')]);
  });

  test('the task’s own app first', () => {
    const [m] = ask('Omar Hejazi', { own: SLACK }).matches;
    expect(m?.pick).toMatchObject({ app: 'slack', id: 'U1' });
    expect(m?.via).toBe('task');
    expect(m?.apps.map((a) => a.app)).toEqual(['slack', 'whatsapp']);
  });

  test('the person is found by any of their names, and goes where the task is', () => {
    const [m] = ask('Omar H', { own: WHATSAPP }).matches;
    expect(m?.name).toBe('Omar Hejazi');
    expect(m?.pick).toMatchObject({ app: 'whatsapp', id: OMAR_WA });
  });

  test('"on" forces an app, and a person with none there is a match with nowhere to write', () => {
    expect(ask('Omar Hejazi', { own: SLACK, on: 'whatsapp' }).matches[0]).toMatchObject({
      pick: { app: 'whatsapp', id: OMAR_WA },
      via: 'on',
    });
    sync(TELEGRAM, []);
    expect(ask('Alex Rivera', { own: SLACK, on: 'slack' }).matches).toEqual([]);
  });

  test('with no identity on the task’s app, the app they last talked on', () => {
    sync(TELEGRAM, [entry('7', 'Alex Rivera')]);
    list.heard(TELEGRAM, '7', 50_000);
    list.heard(WHATSAPP, '491700000009@s.whatsapp.net', 40_000);
    const [m] = ask('Alex Rivera', { own: SLACK }).matches;
    expect(m?.apps.map((a) => a.app).sort()).toEqual(['telegram', 'whatsapp']);
    expect(m?.pick).toMatchObject({ app: 'telegram' });
    expect(m?.via).toBe('last');
  });

  test('else their only app; two apps and no talk is left to the agent', () => {
    expect(ask('Alex Rivera', { own: SLACK }).matches[0]).toMatchObject({ via: 'only', pick: { app: 'whatsapp' } });
    sync(TELEGRAM, [entry('7', 'Alex Rivera')]);
    const [m] = ask('Alex Rivera', { own: SLACK }).matches;
    expect(m?.apps).toHaveLength(2);
    expect(m?.pick).toBeNull();
  });

  test('a name the own app has once wins even when another app has two of it', () => {
    sync(WHATSAPP, [wa('491700000008', 'Sara Khan'), wa('491700000010', 'Sara Ahmed'), wa('491700000007', 'Omar H')]);
    const found = ask('Sara', { own: SLACK }).matches;
    expect(found).toHaveLength(1);
    expect(found[0]?.pick).toMatchObject({ app: 'slack', id: 'U2' });
  });

  test('several people of a name are several matches, each one person with the apps they are on', () => {
    sync(WHATSAPP, [
      wa('491700000007', 'Omar H'),
      wa('491700000008', 'Sara Khan'),
      wa('491700000010', 'Sara Ahmed'),
      wa('491700000011', 'Sara Mourad'),
    ]);
    const found = ask('Sara', { own: TELEGRAM }).matches;
    expect(found.map((m) => m.name)).toEqual(['Sara Ahmed', 'Sara Khan', 'Sara Mourad']);
    expect(found.find((m) => m.name === 'Sara Khan')?.apps.map((a) => a.app)).toEqual(['slack', 'whatsapp']);
  });

  test('of several of one name, the one the task is about, through any of their apps', () => {
    sync(WHATSAPP, [wa('491700000008', 'Sara Khan'), wa('491700000010', 'Sara Ahmed')]);
    const found = ask('Sara', { own: TELEGRAM, prefer: [[WHATSAPP, '491700000010@s.whatsapp.net']] }).matches;
    expect(found.map((m) => m.name)).toEqual(['Sara Ahmed']);
    // the task is about Slack's Sara: the same person on WhatsApp too
    const linked = ask('Sara', { own: TELEGRAM, prefer: [[SLACK, 'U2']] }).matches;
    expect(linked.map((m) => m.name)).toEqual(['Sara Khan']);
  });

  test('a person is named by @handle, by id, or by the ref the agent was given', () => {
    sync(SLACK, [
      entry('U1', 'Omar Hejazi', { handle: 'omar.hejazi', phone: '+49 170 0000007' }),
      entry('U2', 'Sara Khan'),
    ]);
    expect(ask('@omar.hejazi', { own: SLACK }).matches[0]?.name).toBe('Omar Hejazi');
    const id = personOf('Omar Hejazi').id;
    expect(PERSON_REF.test(`person:${id}`)).toBe(true);
    expect(ask(`person:${id}`, { own: WHATSAPP }).matches[0]?.pick).toMatchObject({ app: 'whatsapp', id: OMAR_WA });
    expect(ask('person:p000000000000').matches).toEqual([]);
  });

  test('a name the list does not know matches no one', () => {
    expect(ask('Nobody At All', { own: SLACK }).matches).toEqual([]);
    expect(OMAR_SLACK).toHaveLength(2);
  });
});

describe('the counts', () => {
  test('a full name is never someone with only a part of it, and is found where its al- is written apart', () => {
    sync(SLACK, [entry('U1', 'Omar Al-Khatib')]);
    sync(WHATSAPP, [
      wa('491700000021', 'Omar'),
      wa('491700000022', 'O'),
      wa('491700000023', '~O'),
      wa('491700000024', 'عمر'),
    ]);
    const found = ask('Omar Alkhatib', { own: WHATSAPP }).matches;
    expect(found.map((m) => [m.name, m.pick?.app])).toEqual([['Omar Al-Khatib', 'slack']]);
    expect(ask('Omar Alkhatib', { own: SLACK, on: 'whatsapp' }).matches).toEqual([]);
  });

  test('are what the matcher finds, counts only', () => {
    sync(SLACK, [
      entry('U1', 'Rami Haddad', { phone: '+49 170 1234567' }),
      entry('U2', 'Lena Park'),
      entry('U3', 'Omar Haddad'),
    ]);
    sync(WHATSAPP, [
      wa('491701234567', 'Rami'),
      wa('491700000002', 'Lena Park'),
      wa('491700000003', 'Omar Haddad'),
      wa('491700000004', 'Omar Haddad'),
    ]);
    expect(list.counts()).toEqual({ identities: 7, people: 5, certain: 1, auto: 1, suggested: 0, ambiguous: 1 });
  });
});

describe('a long list', () => {
  test('2,500 made-up contacts are listed, the same ones across two apps joined by their number', () => {
    const first = ['Aya', 'Bader', 'Cem', 'Dina', 'Eli', 'Farah', 'Gus', 'Hana', 'Ivo', 'Jun'];
    const last = ['Alder', 'Birch', 'Cedar', 'Dune', 'Elm', 'Fern', 'Glen', 'Heath', 'Iris', 'Juniper'];
    const number = (i: number) => `4915100${String(i).padStart(5, '0')}`;
    const name = (i: number) => `${first[i % 10]} ${last[Math.floor(i / 10) % 10]} ${i}`;
    sync(
      WHATSAPP,
      Array.from({ length: 2460 }, (_, i) => wa(number(i), name(i))),
    );
    sync(
      SLACK,
      Array.from({ length: 40 }, (_, i) => entry(`U${i}`, `Slack ${name(i * 50)}`, { phone: `+${number(i * 50)}` })),
    );
    const { people } = page();
    expect(people).toHaveLength(2460);
    const linked = people.filter((p) => p.apps.length > 1);
    expect(linked).toHaveLength(40);
    expect(linked.every((p) => p.apps.every((a) => a.link === 'phone'))).toBe(true);
  });
});

describe('who is listed', () => {
  const RAMI = '491700000001@s.whatsapp.net';
  beforeEach(() => {
    sync(WHATSAPP, [
      wa('491700000001', 'Rami Haddad'),
      wa('491700000002', 'Lena Park'),
      wa('491700000003', 'Kai Berg'),
    ]);
    sync(SLACK, [entry('U1', 'Sara Khan'), entry('U2', 'Dana Cole')]);
  });
  const listed = () =>
    list
      .page()
      .people.map((p) => p.name)
      .toSorted();

  test('an address book alone lists no one: it is kept to match and to name people, not shown', () => {
    expect(list.page().people).toEqual([]);
    expect(list.everyone()).toHaveLength(5);
    expect(ask('Kai Berg', { own: WHATSAPP }).matches).toHaveLength(1);
  });

  test('someone who talked with a companion, or was written to, is listed, by either of their ids', () => {
    list.heard(WHATSAPP, RAMI, 5_000);
    sync(WHATSAPP, [wa('491700000002', 'Lena Park', { aliases: ['222@lid'] })]);
    list.heard(WHATSAPP, '222@lid', 6_000);
    expect(listed()).toEqual(['Lena Park', 'Rami Haddad']);
  });

  test('someone given access is listed: by the attachment’s list or by what the companion pushed', () => {
    const access = { ...leafy, access: ['U1'] };
    repos.channels.sync(
      CHANNELS.map((c) => (c.id === SLACK ? { ...c, attach: [access] } : c)),
      at(),
    );
    expect(listed()).toEqual(['Sara Khan']);
    repos.policies.set(SLACK, 'leafy', { access: ['U2'], dryRun: false }, at());
    expect(listed()).toEqual(['Dana Cole', 'Sara Khan']);
  });

  test('what the owner decided keeps people listed: a merge, a split, a turned-down suggestion, an unlink', () => {
    const ids = new Map(list.everyone().map((p) => [p.name, p.id]));
    list.act({ do: 'merge', a: ids.get('Rami Haddad') as string, b: ids.get('Sara Khan') as string });
    expect(listed()).toEqual(['Rami Haddad']);
    expect(list.page().people[0]?.apps).toHaveLength(2);
    list.act({ do: 'dismiss', a: ids.get('Lena Park') as string, b: ids.get('Dana Cole') as string });
    expect(listed()).toEqual(['Dana Cole', 'Lena Park', 'Rami Haddad']);
  });

  test('something seen in use lists both; a suggestion needs one side who matters', () => {
    sync(TELEGRAM, [entry('7', 'Kai'), entry('8', 'Dana')]);
    expect(list.page().suggestions).toEqual([]);
    list.heard(WHATSAPP, '491700000003@s.whatsapp.net', 5_000);
    expect(list.page().suggestions.map((s) => [s.a.name, s.b.name].toSorted())).toEqual([['Kai', 'Kai Berg']]);
    list.seen({ channel: SLACK, id: 'U2' }, { channel: TELEGRAM, id: '8' }, 'sent-on', at());
    expect(listed()).toEqual(['Dana', 'Dana Cole', 'Kai Berg']);
  });

  test('names shared on one app are counted only when one of the people matters', () => {
    sync(SLACK, [
      entry('U1', 'Sara Khan'),
      entry('U2', 'Dana Cole'),
      entry('U3', 'Omar Haddad'),
      entry('U4', 'Omar Haddad'),
    ]);
    sync(WHATSAPP, [wa('491700000005', 'Omar Haddad')]);
    expect(list.page().ambiguous).toBe(0);
    list.heard(SLACK, 'U3', 5_000);
    expect(list.page().ambiguous).toBe(1);
  });

  test('a search finds the others on demand: by name, @handle or number, never the listed again', () => {
    list.heard(WHATSAPP, RAMI, 5_000);
    sync(TELEGRAM, [entry('7', 'Sam Rowe', { handle: 'sam_r' })]);
    const found = (find: string) => list.page(find).found.map((p) => p.name);
    expect(list.page().found).toEqual([]);
    expect(found('khan')).toEqual(['Sara Khan']);
    expect(found('SAM_R')).toEqual(['Sam Rowe']);
    expect(found('+49 170 0000002')).toEqual(['Lena Park']);
    expect(found('rami')).toEqual([]);
    expect(list.page('rami').people.map((p) => p.name)).toEqual(['Rami Haddad']);
  });

  test('a search answers at most 25', () => {
    sync(
      TELEGRAM,
      Array.from({ length: 40 }, (_, i) => entry(`t${i}`, `Guest ${i}`)),
    );
    expect(list.page('guest').found).toHaveLength(25);
  });
});

describe('names', () => {
  test('a name of marks only is no name: the handle or number shows, else that nobody knows them', () => {
    sync(WHATSAPP, [wa('491700000001', '.'), entry('333@lid', '…'), wa('491700000002', ' - ')]);
    sync(SLACK, [entry('U1', '.', { handle: 'rami' }), entry('U2', 'Dana Cole')]);
    expect(
      list
        .everyone()
        .map((p) => p.name)
        .toSorted(),
    ).toEqual(['+49 170 000 000 1', '+49 170 000 000 2', 'Dana Cole', 'Unknown WhatsApp contact', 'rami']);
  });

  test('a stored mark-only name is cleaned on the next sync and never takes part in matching', () => {
    sync(WHATSAPP, [entry('111@lid', 'Rami Haddad')]);
    memory.db.$client.run(`update identities set name = '.' where app_id = '111@lid'`);
    expect(list.everyone()[0]?.name).toBe('Unknown WhatsApp contact');
    sync(WHATSAPP, [entry('111@lid', '.')]);
    expect(memory.db.$client.query(`select name from identities where app_id = '111@lid'`).get()).toEqual({ name: '' });
  });

  test('a person is called by the fullest real name any app has, never by a fallback', () => {
    sync(SLACK, [entry('U1', 'Rami Haddad', { phone: '+49 170 0000001' })]);
    sync(WHATSAPP, [wa('491700000001', '.')]);
    expect(list.everyone().map((p) => p.name)).toEqual(['Rami Haddad']);
  });
});

describe('the order', () => {
  test('the latest talk first, then named people by name, numbers and unknowns last', () => {
    sync(WHATSAPP, [wa('491700000001', 'Rami Haddad'), wa('491700000002', 'Lena Park'), entry('9@lid', '.')]);
    sync(SLACK, [entry('U1', 'Sara Khan'), entry('U2', 'Dana Cole'), entry('U3', '.', { phone: '+971 50 000 0001' })]);
    list.heard(WHATSAPP, '491700000001@s.whatsapp.net', 5_000);
    list.heard(WHATSAPP, '491700000002@s.whatsapp.net', 9_000);
    list.heard(WHATSAPP, '9@lid', 1_000);
    repos.policies.set(SLACK, 'leafy', { access: ['U1', 'U2', 'U3'], dryRun: false }, at());
    expect(list.page().people.map((p) => p.name)).toEqual([
      'Lena Park',
      'Rami Haddad',
      'Unknown WhatsApp contact',
      'Dana Cole',
      'Sara Khan',
      '+971 500 000 001',
    ]);
  });
});
