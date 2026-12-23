// Who is the same person across the chat apps. Pure and deterministic (no model, no I/O): the owner's address book is
// read by this function alone. People are linked by what is certain (the same number or email), by what is likely (the
// same full name, alone on both sides, with no number or email that disagrees) and suggested by what is partial (a
// name's part, an initial) or seen (the owner wrote "Omar on WhatsApp" in a task about Slack's Omar). A name that two
// people in one app share never links anyone. The owner's own choices (together, apart) are facts it never overrides.
import { compareNames, nameOf, parsePhone, type Name, type NameMatch, type Phone, type Word } from './people-names.ts';

export const LINK_SOURCES = ['certain', 'auto', 'suggested', 'owner'] as const;
export type LinkSource = (typeof LINK_SOURCES)[number];

// What a link rests on: a number, an email, equal names, partial names, a name that is equal but a number that isn't,
// or something the owner did in a task.
export type Reason = 'phone' | 'email' | 'phone-assumed' | 'name' | 'partial' | 'differs' | 'sent-on' | 'answered-on';

// One identity as the apps know it: `key` is unique among them, `channel` is the connection (a chat app account) it is in.
export interface Contact {
  key: string;
  channel: string;
  name: string;
  phone: string; // as the app wrote it; '' when it has none
  email: string; // lowercase; '' when it has none
}

export interface Link {
  a: string; // keys, a < b
  b: string;
  source: Exclude<LinkSource, 'owner'>;
  reason: Reason;
}

// Something seen in use: these two identities are probably one person.
export interface Seen {
  a: string;
  b: string;
  reason: Extract<Reason, 'sent-on' | 'answered-on'>;
}

// The owner's choices. `together`: these two are one person; `apart`: they never are.
export interface Facts {
  together: readonly (readonly [string, string])[];
  apart: readonly (readonly [string, string])[];
}

export interface Ambiguity {
  reason: 'phone' | 'email' | 'name';
  keys: string[];
}

export interface Matched {
  links: Link[]; // the certain and auto links that hold, and the suggestions to confirm
  groups: string[][]; // the people: the keys that are one, each of them listed (a person alone is a group of one)
  ambiguous: Ambiguity[];
}

interface Prep {
  contact: Contact;
  name: Name;
  phone: Phone | null;
  keys: string[];
}

export const pairOf = (a: string, b: string): string => (a < b ? `${a}\u0001${b}` : `${b}\u0001${a}`);

// The keys a word is found by: any two words that are one share at least one.
function wordKeys(word: Word): string[] {
  const keys = [`f:${word.fold}`];
  if (word.canon) keys.push(`c:${word.canon}`);
  if (word.skeleton.length >= 2) keys.push(`s:${word.skeleton}`);
  return word.bare ? [...keys, ...wordKeys(word.bare)] : keys;
}

class Groups {
  private readonly parent = new Map<string, string>();

  find(key: string): string {
    let root = key;
    for (let next = this.parent.get(root); next !== undefined && next !== root; next = this.parent.get(root))
      root = next;
    this.parent.set(key, root);
    return root;
  }

  join(a: string, b: string): void {
    const [ra, rb] = [this.find(a), this.find(b)];
    if (ra !== rb) this.parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  }

  members(keys: readonly string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const key of keys) {
      const root = this.find(key);
      out.set(root, [...(out.get(root) ?? []), key]);
    }
    return out;
  }
}

function byChannel(list: readonly Prep[]): Map<string, Prep[]> {
  const out = new Map<string, Prep[]>();
  for (const p of list) out.set(p.contact.channel, [...(out.get(p.contact.channel) ?? []), p]);
  return out;
}

// `home` is the calling code of the owner's own number: a national number written with it (0170…) counts as theirs.
export function match(contacts: readonly Contact[], facts: Facts, evidence: readonly Seen[] = [], home = ''): Matched {
  const list: Prep[] = [...contacts]
    .sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0))
    .map((contact) => {
      const name = nameOf(contact.name);
      return {
        contact,
        name,
        phone: contact.phone ? parsePhone(contact.phone, home) : null,
        keys: [...new Set(name.words.flatMap(wordKeys))],
      };
    });
  const known = new Set(list.map((p) => p.contact.key));
  const apart = new Set(facts.apart.map(([a, b]) => pairOf(a, b)));
  const links = new Map<string, Link>();
  const ambiguous: Ambiguity[] = [];
  const add = (a: string, b: string, source: Link['source'], reason: Reason): void => {
    const pair = pairOf(a, b);
    const old = links.get(pair);
    const rank = { certain: 0, auto: 1, suggested: 2 };
    if (old && rank[old.source] <= rank[source]) return;
    links.set(pair, { a: a < b ? a : b, b: a < b ? b : a, source, reason });
  };

  // a number or an email: one holder in each of two connections is one person; two in one connection is no one's
  const byValue = (value: (p: Prep) => string, reason: 'phone' | 'email'): void => {
    const held = new Map<string, Prep[]>();
    for (const p of list) {
      const v = value(p);
      if (v) held.set(v, [...(held.get(v) ?? []), p]);
    }
    for (const holders of held.values()) {
      const channels = [...byChannel(holders).values()];
      const crowded = channels.filter((c) => c.length > 1);
      if (crowded.length) ambiguous.push({ reason, keys: crowded.flat().map((p) => p.contact.key) });
      const single = channels.filter((c) => c.length === 1).map((c) => c[0] as Prep);
      for (let i = 0; i < single.length; i++) {
        for (let j = i + 1; j < single.length; j++) {
          const [x, y] = [single[i] as Prep, single[j] as Prep];
          const guessed = reason === 'phone' && (x.phone?.assumed === true || y.phone?.assumed === true);
          add(x.contact.key, y.contact.key, guessed ? 'auto' : 'certain', guessed ? 'phone-assumed' : reason);
        }
      }
    }
  };
  byValue((p) => p.phone?.e164 ?? '', 'phone');
  byValue((p) => p.contact.email, 'email');

  // names: who each name matches in the other connections
  const index = new Map<string, Prep[]>();
  for (const p of list) for (const k of p.keys) index.set(k, [...(index.get(k) ?? []), p]);
  const near = new Map<string, Map<string, NameMatch>>(); // key -> the keys its name matches, and how
  for (const p of list) {
    const row = new Map<string, NameMatch>();
    for (const q of new Set(p.keys.flatMap((k) => index.get(k) ?? []))) {
      if (q === p) continue;
      const how = compareNames(p.name, q.name);
      if (how !== 'none') row.set(q.contact.key, how);
    }
    near.set(p.contact.key, row);
  }
  const channelOf = new Map(list.map((p) => [p.contact.key, p.contact.channel]));
  const prepOf = new Map(list.map((p) => [p.contact.key, p]));
  // who of `channel` this key's name matches (`only`: the equal ones)
  const inChannel = (key: string, channel: string, only?: NameMatch): string[] =>
    [...(near.get(key) ?? [])]
      .filter(([k, how]) => channelOf.get(k) === channel && (!only || how === only))
      .map(([k]) => k);
  const disagree = (x: Prep, y: Prep): boolean =>
    Boolean(x.phone && y.phone && x.phone.e164 !== y.phone.e164) ||
    Boolean(x.contact.email && y.contact.email && x.contact.email !== y.contact.email);
  const crowdedNames = new Set<string>();

  for (const p of list) {
    for (const [other, how] of near.get(p.contact.key) ?? []) {
      const q = prepOf.get(other) as Prep;
      if (p.contact.key > q.contact.key || p.contact.channel === q.contact.channel) continue;
      const [cp, cq] = [p.contact.channel, q.contact.channel];
      // alone on both sides: no one else in either connection answers to the name (a full name: no one else has it)
      const only = how === 'equal' ? 'equal' : undefined;
      const alone =
        inChannel(p.contact.key, cq, only).length === 1 &&
        inChannel(q.contact.key, cp, only).length === 1 &&
        (how !== 'equal' ||
          (inChannel(p.contact.key, cp, 'equal').length === 0 && inChannel(q.contact.key, cq, 'equal').length === 0));
      if (!alone) {
        if (how === 'equal') {
          crowdedNames.add(p.contact.key);
          crowdedNames.add(q.contact.key);
        }
        continue;
      }
      if (how === 'equal')
        add(p.contact.key, q.contact.key, disagree(p, q) ? 'suggested' : 'auto', disagree(p, q) ? 'differs' : 'name');
      else add(p.contact.key, q.contact.key, 'suggested', 'partial');
    }
  }
  if (crowdedNames.size) ambiguous.push({ reason: 'name', keys: [...crowdedNames].sort() });

  for (const s of evidence) if (known.has(s.a) && known.has(s.b) && s.a !== s.b) add(s.a, s.b, 'suggested', s.reason);

  // the people: the owner's together first, then what is certain, then what is likely, none of it across an apart
  const groups = new Groups();
  const everyone = list.map((p) => p.contact.key);
  // the two people these keys are, as the keys of each
  const sides = (a: string, b: string): [string[], string[]] => {
    const mine = groups.members(everyone);
    return [mine.get(groups.find(a)) ?? [], mine.get(groups.find(b)) ?? []];
  };
  const crosses = (a: string, b: string): boolean => {
    if (!apart.size) return false;
    const [ga, gb] = sides(a, b);
    return ga.some((x) => gb.some((y) => apart.has(pairOf(x, y))));
  };
  // a likely link never joins people whose numbers or emails disagree
  const disagreeing = (a: string, b: string): boolean => {
    const [ga, gb] = sides(a, b);
    return ga.some((x) => gb.some((y) => disagree(prepOf.get(x) as Prep, prepOf.get(y) as Prep)));
  };
  for (const [a, b] of facts.together) if (known.has(a) && known.has(b)) groups.join(a, b);
  const held: Link[] = [];
  const byKey = (x: Link, y: Link): number => (x.a + x.b < y.a + y.b ? -1 : 1);
  for (const source of ['certain', 'auto'] as const) {
    for (const l of [...links.values()].filter((x) => x.source === source).sort(byKey)) {
      const apartNow = groups.find(l.a) !== groups.find(l.b) && crosses(l.a, l.b);
      if (apartNow) continue;
      if (source === 'auto' && groups.find(l.a) !== groups.find(l.b) && disagreeing(l.a, l.b)) {
        links.set(pairOf(l.a, l.b), { ...l, source: 'suggested', reason: 'differs' });
        continue;
      }
      groups.join(l.a, l.b);
      held.push(l);
    }
  }
  const people = [...groups.members(everyone).values()].map((g) => g.sort());
  const shown = [...links.values()].filter((l) => l.source === 'suggested' && groups.find(l.a) !== groups.find(l.b));
  const open = shown.filter((l) => !crosses(l.a, l.b));
  return {
    links: [...held, ...open].sort(byKey),
    groups: people.sort((x, y) => ((x[0] ?? '') < (y[0] ?? '') ? -1 : 1)),
    ambiguous,
  };
}
