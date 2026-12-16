import type { PersonApp, PersonRow, Suggestion } from '@agentlab/core/hub-people';
import { chatApp } from '@/shared/utils/companion';

const digits = (text: string): string => text.replaceAll(/\D/g, '');

/** Is `q` part of what this app's identity is called, or its handle, or its number? */
const matchesApp = (a: PersonApp, q: string, d: string): boolean =>
  a.name.toLowerCase().includes(q) ||
  a.handle.toLowerCase().includes(q) ||
  (d.length >= 3 && digits(a.phone).includes(d)) ||
  chatApp(a.app).name.toLowerCase().includes(q);

/** A person is found by any of their names, handles, numbers or apps, ignoring case. */
export function matchesPerson(p: PersonRow, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const d = digits(q);
  return p.name.toLowerCase().includes(q) || p.apps.some((a) => matchesApp(a, q, d));
}

export const filterPeople = (people: PersonRow[], query: string): PersonRow[] =>
  people.filter((p) => matchesPerson(p, query));

export const filterSuggestions = (suggestions: Suggestion[], query: string): Suggestion[] =>
  suggestions.filter((s) => matchesPerson(s.a, query) || matchesPerson(s.b, query));

/** The apps a person is on, each once, in their order: "Slack · WhatsApp". */
export function appNames(p: PersonRow): string[] {
  return [...new Set(p.apps.map((a) => chatApp(a.app).name))];
}

/** How an identity joined its person, in words ('' for one that is alone). */
export const LINK_WORDS: Readonly<Record<PersonApp['link'], string>> = {
  '': '',
  phone: 'Same phone number',
  email: 'Same email',
  name: 'Same name',
  owner: 'Linked by you',
};

/** The same, as one sentence about all of a person's apps. */
export const LINK_SENTENCES: Readonly<Record<PersonApp['link'], string>> = {
  '': '',
  phone: 'Linked by the same phone number',
  email: 'Linked by the same email',
  name: 'Linked by the same name',
  owner: 'Linked by you',
};

// From the least sure to the surest.
const WEAKEST_FIRST: readonly PersonApp['link'][] = ['name', 'email', 'phone', 'owner'];

/** How sure a person's apps being one is: the weakest of their links, '' for a person on one app. */
export function howLine(p: PersonRow): string {
  if (p.apps.length < 2) return '';
  const links = new Set(p.apps.map((a) => a.link));
  const weakest = WEAKEST_FIRST.find((l) => links.has(l));
  return weakest ? LINK_WORDS[weakest] : '';
}

const NO_BREAK = String.fromCodePoint(0xa0);

/** How most of a person's apps were joined, said once for all of them ('' for a person on one app); the apps joined
 * some other way say so themselves. A tie goes to the weaker way. */
export function commonLink(p: PersonRow): PersonApp['link'] {
  if (p.apps.length < 2) return '';
  const count = (link: PersonApp['link']) => p.apps.filter((a) => a.link === link).length;
  const best = WEAKEST_FIRST.reduce((top, link) => (count(link) > count(top) ? link : top), WEAKEST_FIRST[0] ?? '');
  return count(best) > 0 ? best : '';
}

/** A number with its middle hidden, "+49 ••• 567", so an identity is told apart without showing the whole number; the
 * spaces do not break, so a narrow line keeps the number whole. */
export function maskPhone(phone: string): string {
  const d = digits(phone);
  return d.length < 7 ? '' : [`+${d.slice(0, 2)}`, '•••', d.slice(-3)].join(NO_BREAK);
}

/** What tells an app's identity from the person's others, on one short line: "Slack · @rami", "WhatsApp · +49 ••• 567". */
export function identityLine(a: PersonApp): string {
  return [chatApp(a.app).name, a.handle ? `@${a.handle}` : maskPhone(a.phone)].filter(Boolean).join(' · ');
}

/** What a link that opens the person in their own app is called to a screen reader: "Open Rami Haddad in Slack". */
export const openLabel = (a: PersonApp): string => `Open ${a.name} in ${chatApp(a.app).name}`;

/** The last time the owner or a companion talked with the person on any app, 0 for never. */
const lastTalk = (p: PersonRow): number => p.apps.reduce((last, a) => Math.max(last, a.lastMs), 0);

/** A name that is a number or says nobody knows them ("Unknown WhatsApp contact"), not one they are called by. */
const unnamed = (name: string): boolean => !/^\p{L}/u.test(name) || /^Unknown .+ contact$/.test(name);

/** What a person's mark takes its initial from: their name, nothing for a number or an unknown contact. */
export const markName = (name: string): string => (unnamed(name) ? '' : name);

/** The default order: the latest talk first, then the ones with a name by name, the unnamed (numbers) last. */
export function sortPeople(people: readonly PersonRow[]): PersonRow[] {
  const keyed = people.map((p) => ({ p, last: lastTalk(p), unnamed: unnamed(p.name), name: p.name.toLowerCase() }));
  keyed.sort((a, b) => b.last - a.last || Number(a.unnamed) - Number(b.unnamed) || a.name.localeCompare(b.name));
  return keyed.map((k) => k.p);
}

/** Why the page says some names are never joined: they are shared by more than one person on one app. */
export function ambiguousNote(n: number): string {
  const [names, are, they] = n === 1 ? ['1 name', 'is', 'It is'] : [`${n} names`, 'are', 'They are'];
  return `${names} ${are} shared by more than one person on one app. ${they} never joined on their own: open one and merge them if they are the same.`;
}

/** How many people the page draws at first, and each time "Show more" is tapped. */
export const PAGE_SIZE = 100;

/** Why the matcher thinks two people are one. */
export const REASON_WORDS: Readonly<Record<Suggestion['reason'], string>> = {
  partial: 'Similar name',
  differs: 'Same name, other number',
  'sent-on': 'You wrote to both',
  'answered-on': 'Answered on both',
};
