import { describe, expect, test } from 'bun:test';
import { match, type Contact, type Facts } from '#packages/core/src/people-match.ts';

const NONE: Facts = { together: [], apart: [] };

// Three connections: a Slack workspace, the owner's WhatsApp and a Telegram bot.
function who(key: string, name: string, extra: Partial<Contact> = {}): Contact {
  const channel = key.startsWith('s') ? 'slack' : key.startsWith('w') ? 'whatsapp' : 'telegram';
  return { key, channel, name, phone: '', email: '', ...extra };
}

const people = (contacts: Contact[], facts = NONE, seen: Parameters<typeof match>[2] = [], home = '') =>
  match(contacts, facts, seen, home);
const sourceOf = (m: ReturnType<typeof match>, a: string, b: string) =>
  m.links.find((l) => (l.a === a && l.b === b) || (l.a === b && l.b === a));
const together = (m: ReturnType<typeof match>, a: string, b: string) =>
  m.groups.some((g) => g.includes(a) && g.includes(b));

describe('certain: the same number or email', () => {
  test('a Slack profile phone and a WhatsApp number are one person whatever their names', () => {
    const m = people([
      who('s1', 'Sam Rivers', { phone: '+49 170 1234567' }),
      who('w1', 'Sammy (gym)', { phone: '+491701234567' }),
    ]);
    expect(sourceOf(m, 's1', 'w1')).toMatchObject({ source: 'certain', reason: 'phone' });
    expect(together(m, 's1', 'w1')).toBe(true);
  });

  test('the same email is one person', () => {
    const m = people([
      who('s1', 'Dara Quinn', { email: 'dara@example.com' }),
      who('t1', 'dq', { email: 'dara@example.com' }),
    ]);
    expect(sourceOf(m, 's1', 't1')).toMatchObject({ source: 'certain', reason: 'email' });
  });

  test('a number written without its country is a likely match, not a certain one', () => {
    const m = people(
      [who('s1', 'Zoe Muller', { phone: '0170 1234567' }), who('w1', 'Zoe', { phone: '+491701234567' })],
      NONE,
      [],
      '49',
    );
    expect(sourceOf(m, 's1', 'w1')).toMatchObject({ source: 'auto', reason: 'phone-assumed' });
  });

  test('a number two people of one app hold links no one', () => {
    const m = people([
      who('s1', 'Front Desk', { phone: '+49 30 1234567' }),
      who('s2', 'Night Desk', { phone: '+49 30 1234567' }),
      who('w1', 'Front Desk', { phone: '+49301234567' }),
    ]);
    expect(m.links.filter((l) => l.source === 'certain')).toEqual([]);
    expect(m.ambiguous.some((a) => a.reason === 'phone' && a.keys.includes('s1') && a.keys.includes('s2'))).toBe(true);
  });

  test('two people in two apps with different numbers are not made one by a number', () => {
    const m = people([
      who('s1', 'Lena Park', { phone: '+49 170 1234567' }),
      who('w1', 'Lena Park', { phone: '+49 171 7654321' }),
    ]);
    expect(sourceOf(m, 's1', 'w1')).toMatchObject({ source: 'suggested', reason: 'differs' });
    expect(together(m, 's1', 'w1')).toBe(false);
  });
});

describe('auto: equal full names, alone on both sides', () => {
  test('the same full name in two apps is one person', () => {
    const m = people([who('s1', 'Rami Haddad'), who('w1', 'Rami Haddad'), who('t1', 'Someone Else')]);
    expect(sourceOf(m, 's1', 'w1')).toMatchObject({ source: 'auto', reason: 'name' });
    expect(m.groups).toEqual([['s1', 'w1'], ['t1']]);
  });

  test('Arabic against Latin, with another spelling of the name', () => {
    const m = people([who('s1', 'Mohamed Al-Khalil'), who('w1', 'محمد الخليل'), who('t1', 'Muhammad Khalil')]);
    expect(m.groups).toEqual([['s1', 't1', 'w1']]);
    expect(m.links.every((l) => l.source === 'auto')).toBe(true);
  });

  test('a single name is never enough', () => {
    const m = people([who('s1', 'Omar'), who('w1', 'Omar')]);
    expect(sourceOf(m, 's1', 'w1')?.source).toBe('suggested');
    expect(m.groups).toEqual([['s1'], ['w1']]);
  });

  test('twins: two people of one name in one app never link, and the name is reported as ambiguous', () => {
    const m = people([who('s1', 'Omar Haddad'), who('s2', 'Omar Haddad'), who('w1', 'Omar Haddad')]);
    expect(m.links).toEqual([]);
    expect(m.groups).toEqual([['s1'], ['s2'], ['w1']]);
    expect(m.ambiguous).toEqual([{ reason: 'name', keys: ['s1', 's2', 'w1'] }]);
  });

  test('twins in the other app too: two and two link none', () => {
    const m = people([
      who('s1', 'Omar Haddad'),
      who('s2', 'Omar Haddad'),
      who('w1', 'Omar Haddad'),
      who('w2', 'عمر حداد'),
    ]);
    expect(m.links).toEqual([]);
  });

  test('twins told apart by numbers are still twins by name: certain links hold, the name links none', () => {
    const m = people([
      who('s1', 'Omar Haddad', { phone: '+971 50 111 2222' }),
      who('s2', 'Omar Haddad', { phone: '+971 50 333 4444' }),
      who('w1', 'Omar Haddad', { phone: '+971501112222' }),
      who('w2', 'Omar Haddad', { phone: '+971503334444' }),
    ]);
    expect(m.groups).toEqual([
      ['s1', 'w1'],
      ['s2', 'w2'],
    ]);
    expect(m.links.every((l) => l.source === 'certain')).toBe(true);
  });

  test('equal names with an email that differs are suggested, not linked', () => {
    const m = people([
      who('s1', 'Kai Berg', { email: 'kai@example.com' }),
      who('w1', 'Kai Berg'),
      who('t1', 'Kai Berg', { email: 'kai.berg@example.org' }),
    ]);
    expect(sourceOf(m, 's1', 't1')).toMatchObject({ source: 'suggested', reason: 'differs' });
    expect(sourceOf(m, 's1', 'w1')).toMatchObject({ source: 'auto' });
    // the one with no email to disagree does not join them through itself
    expect(sourceOf(m, 'w1', 't1')).toMatchObject({ source: 'suggested', reason: 'differs' });
    expect(m.groups).toEqual([['s1', 'w1'], ['t1']]);
  });

  test('a first name alone in the other app does not stand in the way of a full name', () => {
    const m = people([who('s1', 'Rami Haddad'), who('w1', 'Rami Haddad'), who('w2', 'Rami')]);
    expect(sourceOf(m, 's1', 'w1')?.source).toBe('auto');
    expect(sourceOf(m, 's1', 'w2')).toBeUndefined(); // two answer to Rami Haddad's first name there: nobody is suggested
  });
});

describe('suggested: a part of a name, or what was seen', () => {
  test('a first name against a full name is a suggestion', () => {
    const m = people([who('s1', 'Rami Haddad'), who('w1', 'Rami')]);
    expect(sourceOf(m, 's1', 'w1')).toMatchObject({ source: 'suggested', reason: 'partial' });
    expect(m.groups).toEqual([['s1'], ['w1']]);
  });

  test('an initial against a name', () => {
    const m = people([who('s1', 'Mohammed Khalil'), who('w1', 'M. Khalil')]);
    expect(sourceOf(m, 's1', 'w1')?.source).toBe('suggested');
  });

  test('a first name two people share is not suggested for either', () => {
    const m = people([who('s1', 'Rami Haddad'), who('s2', 'Rami Nasser'), who('w1', 'Rami')]);
    expect(m.links).toEqual([]);
  });

  test('what was seen in use is a suggestion between names that share nothing', () => {
    const m = people([who('s1', 'Rami Haddad'), who('w1', 'Ram (work)')], NONE, [
      { a: 's1', b: 'w1', reason: 'sent-on' },
    ]);
    expect(sourceOf(m, 's1', 'w1')).toMatchObject({ source: 'suggested', reason: 'sent-on' });
    expect(together(m, 's1', 'w1')).toBe(false);
  });

  test('what was seen about a person who is gone is ignored', () => {
    const m = people([who('s1', 'Rami Haddad')], NONE, [{ a: 's1', b: 'w9', reason: 'answered-on' }]);
    expect(m.links).toEqual([]);
  });

  test('a suggestion between people already one is no suggestion', () => {
    const m = people(
      [who('s1', 'Rami Haddad', { phone: '+49 170 1234567' }), who('w1', 'Rami', { phone: '+491701234567' })],
      NONE,
      [{ a: 's1', b: 'w1', reason: 'sent-on' }],
    );
    expect(m.links).toEqual([{ a: 's1', b: 'w1', source: 'certain', reason: 'phone' }]);
  });
});

describe("the owner's choices are facts", () => {
  const rami = [who('s1', 'Rami Haddad'), who('w1', 'Rami Haddad'), who('t1', 'Rami Haddad')];

  test('apart is never linked again, by name or by number', () => {
    const named = people(rami, { together: [], apart: [['s1', 'w1']] });
    expect(together(named, 's1', 'w1')).toBe(false);
    expect(sourceOf(named, 's1', 'w1')).toBeUndefined();
    const numbered = people(
      [who('s1', 'A One', { phone: '+49 170 1234567' }), who('w1', 'B Two', { phone: '+491701234567' })],
      { together: [], apart: [['w1', 's1']] },
    );
    expect(numbered.groups).toEqual([['s1'], ['w1']]);
  });

  test('apart holds through a third identity that links to both', () => {
    const m = people(rami, { together: [], apart: [['s1', 'w1']] });
    // t1 joins one of them; the other is kept out of the person
    const joined = m.groups.find((g) => g.includes('t1')) ?? [];
    expect(joined.includes('s1') && joined.includes('w1')).toBe(false);
    expect(joined.length).toBe(2);
  });

  test('together is one person whatever the matcher thinks', () => {
    const m = people([who('s1', 'Rami Haddad'), who('w1', 'Totally Different')], {
      together: [['s1', 'w1']],
      apart: [],
    });
    expect(m.groups).toEqual([['s1', 'w1']]);
    expect(m.links).toEqual([]);
  });

  test('together outranks an apart the matcher alone would keep', () => {
    const m = people(rami, { together: [['s1', 'w1']], apart: [['s1', 'w1']] });
    expect(together(m, 's1', 'w1')).toBe(true);
  });

  test('a fact about someone no longer listed is kept out of the way', () => {
    const m = people([who('s1', 'Rami Haddad')], { together: [['s1', 'w9']], apart: [['s1', 'x9']] });
    expect(m.groups).toEqual([['s1']]);
  });

  test('a suggestion the owner turned down stays down', () => {
    const m = people([who('s1', 'Rami Haddad'), who('w1', 'Rami')], { together: [], apart: [['s1', 'w1']] });
    expect(m.links).toEqual([]);
  });
});

describe('the whole address book', () => {
  test('the same answer in any order', () => {
    const book = [
      who('s1', 'Rami Haddad', { phone: '+49 170 1234567' }),
      who('s2', 'Lena Park'),
      who('s3', 'نادر شكري'),
      who('w1', 'Rami H', { phone: '+491701234567' }),
      who('w2', 'Lena Park'),
      who('w3', 'Nader Shukri'),
      who('t1', 'Lena'),
    ];
    const forward = people(book);
    const backward = people([...book].toReversed());
    expect(backward).toEqual(forward);
    expect(forward.groups).toEqual([['s1', 'w1'], ['s2', 'w2'], ['s3', 'w3'], ['t1']]);
    expect(sourceOf(forward, 's2', 't1')?.source).toBe('suggested');
  });

  test('a thousand contacts match in a moment', () => {
    const first = ['Omar', 'Rami', 'Lena', 'Kai', 'Dara', 'Sam', 'Zoe', 'Nader', 'Salma', 'Yusuf'];
    const last = ['Haddad', 'Park', 'Berg', 'Quinn', 'Rivers', 'Muller', 'Shukri', 'Khalil', 'Rahal', 'Nasser'];
    // a third word no spelling rule folds with another: consonants between vowels, no letter twice running
    const consonants = 'bdfglmnrstvz';
    const code = (n: number): string =>
      [n % 12, Math.floor(n / 12) % 12, Math.floor(n / 144) % 12].map((k) => consonants[k]).join('a');
    const book: Contact[] = [];
    for (let i = 0; i < 500; i++) {
      const name = `${first[i % 10]} ${last[Math.floor(i / 10) % 10]} ${code(i)}`;
      book.push(who(`s${i}`, name), who(`w${i}`, name));
    }
    const started = performance.now();
    const m = people(book);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(m.groups.length).toBe(500);
  });
});
