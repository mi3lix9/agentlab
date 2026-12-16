// The people list: who is who across the person's chat apps. Each app's address book is read into identities; the
// matcher (@agentlab/core/people-match, pure) says which are one person; this keeps the answer (people, links) stable and
// applies the owner's choices as facts it never overrides. It also says whom a name means and on which app (resolve).
// Nothing here leaves the service but through the owner's own hub page and their companions' resolve calls.
import { randomUUID } from 'node:crypto';
import { adapter, CHAT_APPS, isChatApp, type ChatApp } from '@agentlab/core/chat-apps';
import { emailKey } from '@agentlab/core/person-rules';
import { openUrl } from '@agentlab/core/people-open';
import type { PeopleAct, PersonApp, PersonRow, Suggestion } from '@agentlab/core/hub-people';
import { match, pairOf, type Contact, type Matched, type Reason } from '@agentlab/core/people-match';
import { callingCode, compareNames, hasName, nameOf, sameName, shownName } from '@agentlab/core/people-names';
import type { Match, PeopleView, Ref, Resolution, ResolveAsk, Spot, Via } from '@agentlab/core/people';
import type { AddressEntry } from '@agentlab/platform/chat';
import { ChannelRefused } from '@/features/channels/errors.ts';
import type { ChannelsPeopleRepository, PairRow } from '@/features/channels/people.repository.ts';
import type { IdentityRow, PersonLinkRow } from '@/features/channels/schema.ts';

type Repo = ChannelsPeopleRepository['Service'];

const keyOf = (channel: string, id: string): string => `${channel}\u0001${id}`;
const rowKey = (i: Pick<IdentityRow, 'channelId' | 'appId'>): string => keyOf(i.channelId, i.appId);
const newPersonId = (): string => `p${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const wordsIn = (name: string): number => name.split(/\s+/).filter(Boolean).length;
const digitsOf = (text: string): string => text.replaceAll(/\D/g, '');

// What an agent writes as "to" for a person it was told of: `person:<id>`.
export const PERSON_REF = /^person:(p[0-9a-f]{12})$/;

const SUGGESTION_RANK: readonly string[] = ['sent-on', 'answered-on', 'partial', 'differs'];

// What the owner (or a task) saw to be one person: a link that makes someone matter to the companions.
const SEEN = new Set(['sent-on', 'answered-on']);

// How many people a search through everyone else answers.
export const FOUND_MAX = 25;

// People are ordered by when they last talked with the owner or a companion (the latest first), then by name; a name
// that does not start with a letter (a number) or says nobody knows them comes after the ones that are named.
const unnamed = (name: string): boolean => !/^\p{L}/u.test(name) || /^Unknown .+ contact$/.test(name);
const byActivity = (a: PersonRow, b: PersonRow): number => {
  const last = (p: PersonRow): number => p.apps.reduce((at, x) => Math.max(at, x.lastMs), 0);
  return (
    last(b) - last(a) ||
    Number(unnamed(a.name)) - Number(unnamed(b.name)) ||
    a.name.toLowerCase().localeCompare(b.name.toLowerCase())
  );
};

export interface Counts {
  identities: number;
  people: number;
  certain: number;
  auto: number;
  suggested: number;
  ambiguous: number;
}

export class PeopleList {
  private readonly repo: Repo;
  private readonly any = new Map<string, string>(); // channel + an id or alias -> the identity's own id
  private readonly apps = new Map<string, ChatApp>(); // channel -> its app
  private readonly spaces = new Map<string, string>(); // channel -> its workspace's address, as its transport said
  private ambiguous: string[][] | null = null; // the identities (keys) of each name the last match found shared on one app; null until it ran

  constructor(repo: Repo) {
    this.repo = repo;
  }

  // A channel's workspace address (Slack's), which opens its people in the app.
  workspace(channel: string, address: string): void {
    if (address) this.spaces.set(channel, address);
  }

  // The identity an app id (or one of its aliases) names in a channel.
  private own(channel: string, id: string): string | undefined {
    if (!this.any.size) {
      for (const i of this.repo.identities()) {
        this.any.set(keyOf(i.channelId, i.appId), i.appId);
        for (const a of i.aliases) this.any.set(keyOf(i.channelId, a), i.appId);
      }
    }
    return this.any.get(keyOf(channel, id));
  }

  private appOf(channel: string): ChatApp | undefined {
    if (!this.apps.size) {
      for (const c of this.repo.apps()) if (isChatApp(c.app)) this.apps.set(c.id, c.app);
    }
    return this.apps.get(channel);
  }

  private appOfRow(i: IdentityRow): ChatApp {
    return this.appOf(i.channelId) ?? 'slack';
  }

  // --- reading the apps -------------------------------------------------------------------------------------------

  // A channel's address book, as its app lists it now: new people appear, changed ones change, and the matcher runs again
  // when anything did. A list that says nothing yet (not connected) changes nothing, so no one goes missing with it.
  sync(channel: string, book: readonly AddressEntry[], nowMs = Date.now()): boolean {
    const seen = new Set<string>();
    const listed = book.flatMap((e) => {
      if (!e.id || seen.has(e.id)) return [];
      seen.add(e.id);
      return [
        {
          appId: e.id,
          name: hasName(e.name) ? e.name.trim() : '', // shown as its handle, number or "Unknown ... contact" (shown())
          phone: e.phone.trim(),
          email: emailKey(e.email),
          handle: e.handle,
          aliases: [...e.aliases],
        },
      ];
    });
    if (!listed.length) return false;
    const changed = this.repo.transaction(() => this.repo.list(channel, listed, newPersonId, nowMs));
    if (!changed) return false;
    this.any.clear();
    this.apps.clear();
    this.recompute(nowMs);
    return true;
  }

  // Someone talked with the owner or the companion in this channel (a message from them, one to them).
  heard(channel: string, id: string, atMs = Date.now()): void {
    const own = this.own(channel, id);
    if (own) this.repo.touch(channel, own, atMs);
  }

  // --- who is who -------------------------------------------------------------------------------------------------

  // The calling code of the owner's own WhatsApp number: the country a national number of someone else's is taken in.
  private homeCode(): string {
    for (const c of this.repo.apps()) {
      if (c.app !== 'whatsapp' || !c.appOwner) continue;
      const code = callingCode(c.appOwner.split('@')[0] ?? '');
      if (code) return code;
    }
    return '';
  }

  private run(): { matched: Matched; all: IdentityRow[]; links: PersonLinkRow[] } {
    const all = this.repo.identities();
    const links = this.repo.links();
    const contacts: Contact[] = all
      .filter((i) => i.present)
      .map((i) => ({ key: rowKey(i), channel: i.channelId, name: i.name, phone: i.phone, email: i.email }));
    const pair = (l: PairRow): [string, string] => [keyOf(l.aChannel, l.aId), keyOf(l.bChannel, l.bId)];
    const matched = match(
      contacts,
      { together: links.filter((l) => l.source === 'owner').map(pair), apart: this.repo.apart().map(pair) },
      links
        .filter((l) => l.source === 'suggested' && (l.reason === 'sent-on' || l.reason === 'answered-on'))
        .map((l) => ({ a: pair(l)[0], b: pair(l)[1], reason: l.reason as 'sent-on' | 'answered-on' })),
      this.homeCode(),
    );
    return { matched, all, links };
  }

  // Match again and keep the answer: a person keeps their id for as long as most of their identities stay together.
  recompute(nowMs = Date.now()): Matched {
    return this.repo.transaction(() => {
      const { matched, all } = this.run();
      this.ambiguous = matched.ambiguous.map((a) => a.keys);
      const current = new Map(all.map((i) => [rowKey(i), i.personId]));
      const created = new Map(this.repo.peopleIds().map((p) => [p.id, p.createdMs]));
      const unkey = (key: string): [string, string] => key.split('\u0001') as [string, string];
      const claimed = new Set<string>();
      const groups = new Map<string, [string, string][]>();
      for (const group of [...matched.groups].sort((a, b) => b.length - a.length)) {
        const votes = new Map<string, number>();
        for (const key of group) {
          const id = current.get(key);
          if (id && !claimed.has(id)) votes.set(id, (votes.get(id) ?? 0) + 1);
        }
        const best = [...votes].sort(
          (a, b) => b[1] - a[1] || (created.get(a[0]) ?? 0) - (created.get(b[0]) ?? 0) || (a[0] < b[0] ? -1 : 1),
        )[0];
        const id = best?.[0] ?? newPersonId();
        claimed.add(id);
        groups.set(id, group.map(unkey));
      }
      this.repo.assign(groups, nowMs);
      const toPair = (a: string, b: string): PairRow => {
        const [aChannel, aId] = unkey(a);
        const [bChannel, bId] = unkey(b);
        return { aChannel, aId, bChannel, bId };
      };
      this.repo.replaceMatched(
        matched.links.map((l) => ({ ...toPair(l.a, l.b), source: l.source, reason: l.reason })),
        nowMs,
      );
      // a suggestion between identities that are now one person is moot
      const person = new Map<string, string>();
      for (const [id, members] of groups) for (const [c, a] of members) person.set(keyOf(c, a), id);
      this.repo.dropLinks(
        this.repo
          .links()
          .filter((l) => {
            const [a, b] = [person.get(keyOf(l.aChannel, l.aId)), person.get(keyOf(l.bChannel, l.bId))];
            return l.source === 'suggested' && a !== undefined && a === b;
          })
          .map(({ aChannel, aId, bChannel, bId }) => ({ aChannel, aId, bChannel, bId })),
        ['suggested'],
      );
      return matched;
    });
  }

  // How many of each the matcher finds now: counts only.
  counts(): Counts {
    const { matched, all } = this.run();
    const count = (source: string): number => matched.links.filter((l) => l.source === source).length;
    return {
      identities: all.filter((i) => i.present).length,
      people: matched.groups.length,
      certain: count('certain'),
      auto: count('auto'),
      suggested: count('suggested'),
      ambiguous: matched.ambiguous.length,
    };
  }

  // --- the owner's page -------------------------------------------------------------------------------------------

  // What an identity is called: its name, else its handle or number, else that it is unknown (never an id).
  private shown(i: IdentityRow): string {
    return shownName(i, adapter(this.appOfRow(i)).name);
  }

  // A person's name: the fullest real name any of their identities has (a Slack "Omar Hejazi" over a contact saved as
  // "Omar"), else what the first is shown as.
  private nameOfPerson(members: readonly IdentityRow[]): string | undefined {
    const named = members.filter((i) => hasName(i.name));
    const fullest = [...named].sort((a, b) => wordsIn(b.name) - wordsIn(a.name))[0];
    const first = members[0];
    return fullest ? fullest.name.trim() : first ? this.shown(first) : undefined;
  }

  // Who matters to the person's companions: those who talked with the owner or a companion (either way), were given
  // access, or have something the owner decided (a merge, an unlink or a split) or a task saw (written to as one,
  // answered as one). The rest of an address book is kept for matching and for naming whom a task means, not listed.
  // The keys of their identities.
  private mattering(all: readonly IdentityRow[], links: readonly PersonLinkRow[]): Set<string> {
    const keys = new Set<string>();
    for (const i of all) if (i.lastMs > 0) keys.add(rowKey(i));
    for (const a of this.repo.allowed()) {
      const id = this.own(a.channel, a.user);
      if (id) keys.add(keyOf(a.channel, id));
    }
    for (const l of links) {
      if (l.source === 'owner' || (l.source === 'suggested' && SEEN.has(l.reason))) {
        keys.add(keyOf(l.aChannel, l.aId));
        keys.add(keyOf(l.bChannel, l.bId));
      }
    }
    for (const p of this.repo.apart()) {
      keys.add(keyOf(p.aChannel, p.aId));
      keys.add(keyOf(p.bChannel, p.bId));
    }
    return keys;
  }

  // Whom a search means among the identities: a part of their name, @handle or number.
  private searched(i: IdentityRow, query: string): boolean {
    const q = query.toLowerCase();
    const d = digitsOf(q);
    return (
      this.shown(i).toLowerCase().includes(q) ||
      i.handle.toLowerCase().includes(q) ||
      (d.length >= 3 && digitsOf(i.phone).includes(d))
    );
  }

  // The people as the page shows them (those of `keep`): each with its identities and how each joined.
  private rowsOf(all: readonly IdentityRow[], links: readonly PersonLinkRow[], keep: ReadonlySet<string>): PersonRow[] {
    const byPerson = new Map<string, IdentityRow[]>();
    for (const i of all) if (keep.has(i.personId)) byPerson.set(i.personId, [...(byPerson.get(i.personId) ?? []), i]);
    const rank = { owner: 0, certain: 1, auto: 2, suggested: 3 };
    const out: PersonRow[] = [];
    for (const [id, members] of byPerson) {
      const keys = new Set(members.map(rowKey));
      const joinedBy = (i: IdentityRow): PersonApp['link'] => {
        let best: PersonLinkRow | undefined;
        for (const l of links) {
          if (l.source === 'suggested') continue;
          const [a, b] = [keyOf(l.aChannel, l.aId), keyOf(l.bChannel, l.bId)];
          const mine = rowKey(i);
          const other = a === mine ? b : b === mine ? a : '';
          if (other && keys.has(other) && (!best || rank[l.source] < rank[best.source])) best = l;
        }
        if (!best || best.source === 'suggested') return '';
        if (best.source === 'certain') return best.reason === 'email' ? 'email' : 'phone';
        return best.source === 'auto' ? 'name' : 'owner';
      };
      const apps = members
        .map((i): PersonApp => {
          const app = this.appOfRow(i);
          return {
            channel: i.channelId,
            app,
            id: i.appId,
            name: this.shown(i),
            handle: i.handle,
            phone: i.phone,
            url: openUrl(app, { id: i.appId, handle: i.handle, phone: i.phone }, this.spaces.get(i.channelId) ?? ''),
            link: members.length > 1 ? joinedBy(i) : '',
            lastMs: i.lastMs,
            gone: !i.present,
          };
        })
        .sort(
          (a, b) =>
            Number(a.gone) - Number(b.gone) ||
            CHAT_APPS.indexOf(a.app as ChatApp) - CHAT_APPS.indexOf(b.app as ChatApp) ||
            a.name.localeCompare(b.name),
        );
      out.push({ id, name: this.nameOfPerson(members) ?? id, apps });
    }
    return out.sort(byActivity);
  }

  // The people who matter, most recent first; with `find`, the others (up to FOUND_MAX) it matches, on demand.
  page(find = ''): PeopleView {
    const all = this.repo.identities();
    const links = this.repo.links();
    const personOf = new Map(all.map((i) => [rowKey(i), i.personId]));
    const matter = this.mattering(all, links);
    const listed = new Set([...matter].flatMap((k) => personOf.get(k) ?? []));
    const present = new Set(all.filter((i) => i.present).map(rowKey));
    const apart = new Set(this.repo.apart().map((p) => pairOf(keyOf(p.aChannel, p.aId), keyOf(p.bChannel, p.bId))));
    // a suggestion is for people who matter, with whoever the matcher thinks they are
    const pairs = new Map<string, { x: string; y: string; reason: Suggestion['reason'] }>();
    for (const l of links) {
      if (l.source !== 'suggested') continue;
      const [a, b] = [keyOf(l.aChannel, l.aId), keyOf(l.bChannel, l.bId)];
      const [pa, pb] = [personOf.get(a), personOf.get(b)];
      if (!pa || !pb || pa === pb || !present.has(a) || !present.has(b) || apart.has(pairOf(a, b))) continue;
      if (!listed.has(pa) && !listed.has(pb)) continue;
      const [x, y] = pa < pb ? [pa, pb] : [pb, pa];
      const key = `${x}.${y}`;
      const reason = l.reason as Suggestion['reason'];
      const old = pairs.get(key);
      if (old && SUGGESTION_RANK.indexOf(old.reason) <= SUGGESTION_RANK.indexOf(reason)) continue;
      pairs.set(key, { x, y, reason });
    }
    const query = find.trim();
    const others = query
      ? [...new Set(all.filter((i) => !listed.has(i.personId) && this.searched(i, query)).map((i) => i.personId))]
      : [];
    const wanted = new Set([
      ...listed,
      ...others.slice(0, FOUND_MAX),
      ...[...pairs.values()].flatMap((p) => [p.x, p.y]),
    ]);
    const rows = new Map(this.rowsOf(all, links, wanted).map((p) => [p.id, p]));
    const best = new Map<string, Suggestion>();
    for (const [key, { x, y, reason }] of pairs) {
      const [personA, personB] = [rows.get(x), rows.get(y)];
      if (!personA || !personB) continue;
      best.set(key, { key, a: personA, b: personB, reason });
    }
    const known = (ids: Iterable<string>): PersonRow[] => [...ids].flatMap((id) => rows.get(id) ?? []).sort(byActivity);
    // the names two people of one app share, of those who matter (the others are kept apart quietly)
    const shared = (this.ambiguous ??= this.run().matched.ambiguous.map((a) => a.keys)).filter((keys) =>
      keys.some((k) => matter.has(k)),
    );
    return {
      people: known(listed),
      found: known(others.slice(0, FOUND_MAX)),
      suggestions: [...best.values()].sort((a, b) => a.a.name.localeCompare(b.a.name)),
      ambiguous: shared.length,
    };
  }

  // Every person the apps list, whether they matter or not.
  everyone(): PersonRow[] {
    const all = this.repo.identities();
    return this.rowsOf(all, this.repo.links(), new Set(all.map((i) => i.personId)));
  }

  // --- what the owner does ----------------------------------------------------------------------------------------

  private membersOf(person: string): IdentityRow[] {
    const rows = this.repo.identities().filter((i) => i.personId === person);
    if (!rows.length) throw ChannelRefused.of('that person is not in your list any more (it changed: reload)');
    return rows;
  }

  private cross(a: readonly IdentityRow[], b: readonly IdentityRow[]): PairRow[] {
    return a.flatMap((x) =>
      b.map((y) => ({ aChannel: x.channelId, aId: x.appId, bChannel: y.channelId, bId: y.appId })),
    );
  }

  act(act: PeopleAct, nowMs = Date.now()): void {
    this.repo.transaction(() => {
      switch (act.do) {
        case 'merge': {
          if (act.a === act.b) throw ChannelRefused.of('that is one person already');
          const pairs = this.cross(this.membersOf(act.a), this.membersOf(act.b));
          this.repo.dropApart(pairs);
          this.repo.dropLinks(pairs, ['suggested']);
          for (const p of pairs) this.repo.addLink({ ...p, source: 'owner', reason: 'owner' }, nowMs);
          break;
        }
        case 'dismiss': {
          const pairs = this.cross(this.membersOf(act.a), this.membersOf(act.b));
          for (const p of pairs) this.repo.addApart(p, nowMs);
          this.repo.dropLinks(pairs);
          break;
        }
        case 'unlink': {
          const me = this.repo.identities().find((i) => i.channelId === act.channel && i.appId === act.id);
          if (!me) throw ChannelRefused.of('that identity is not in your list any more (it changed: reload)');
          const others = this.membersOf(me.personId).filter((i) => rowKey(i) !== rowKey(me));
          const pairs = this.cross([me], others);
          for (const p of pairs) this.repo.addApart(p, nowMs);
          this.repo.dropLinks(pairs);
          this.repo.assign(new Map([[newPersonId(), [[me.channelId, me.appId]]]]), nowMs);
          break;
        }
        case 'split': {
          const members = this.membersOf(act.person);
          const pairs = members.flatMap((x, i) => this.cross([x], members.slice(i + 1)));
          for (const p of pairs) this.repo.addApart(p, nowMs);
          this.repo.dropLinks(pairs);
          const fresh = new Map<string, [string, string][]>(
            members.slice(1).map((m) => [newPersonId(), [[m.channelId, m.appId]]]),
          );
          this.repo.assign(fresh, nowMs);
          break;
        }
      }
      this.recompute(nowMs);
    });
    this.any.clear();
  }

  // Two identities were seen to be one person in use: a suggestion, unless they are one already or the owner said not.
  seen(a: Ref, b: Ref, reason: Extract<Reason, 'sent-on' | 'answered-on'>, nowMs = Date.now()): void {
    const [ida, idb] = [this.own(a.channel, a.id), this.own(b.channel, b.id)];
    if (!ida || !idb) return;
    const rows = this.repo.identities();
    const x = rows.find((i) => i.channelId === a.channel && i.appId === ida);
    const y = rows.find((i) => i.channelId === b.channel && i.appId === idb);
    if (!x || !y || rowKey(x) === rowKey(y) || x.personId === y.personId || !x.present || !y.present) return;
    const pair = pairOf(rowKey(x), rowKey(y));
    if (this.repo.apart().some((p) => pairOf(keyOf(p.aChannel, p.aId), keyOf(p.bChannel, p.bId)) === pair)) return;
    this.repo.transaction(() => {
      this.repo.addLink(
        { aChannel: x.channelId, aId: x.appId, bChannel: y.channelId, bId: y.appId, source: 'suggested', reason },
        nowMs,
      );
    });
  }

  // --- naming a person --------------------------------------------------------------------------------------------

  // Whom a name means, and where to write to them. The app the agent named answers alone; else the task's own app, and the
  // others only when it has no one of that name. A name means a person: one found on several apps is one.
  resolve(ask: ResolveAsk): Resolution {
    const rows = this.repo.identities().filter((i) => i.present);
    const ownApp = ask.own ? this.appOf(ask.own) : undefined;
    const query = ask.name.trim().replace(/^@+/, '');
    const ref = PERSON_REF.exec(query)?.[1];
    if (ref) {
      return { matches: rows.some((i) => i.personId === ref) ? [this.match(ref, rows, [], ask, ownApp)] : [] };
    }
    const lower = query.toLowerCase();
    const named = nameOf(query);
    // in one app: the people named exactly (or by @handle or id), else those whose name holds it
    const hitsIn = (app: ChatApp): IdentityRow[] => {
      const here = rows.filter((i) => this.appOfRow(i) === app);
      const exact = here.filter(
        (i) =>
          sameName(named, nameOf(i.name)) ||
          i.handle.toLowerCase() === lower ||
          i.appId === query ||
          i.aliases.includes(query),
      );
      return exact.length ? exact : here.filter((i) => compareNames(named, nameOf(i.name)) !== 'none');
    };
    let hits: IdentityRow[];
    if (ask.on) hits = hitsIn(ask.on);
    else {
      const own = ownApp ? hitsIn(ownApp) : [];
      hits = own.length ? own : CHAT_APPS.filter((app) => app !== ownApp).flatMap(hitsIn);
    }
    let persons = [...new Set(hits.map((i) => i.personId))];
    // of several of one name, the one the task is about (through any of their apps)
    const about = new Set(
      ask.prefer.flatMap((r) => {
        const id = this.own(r.channel, r.id);
        const row = id ? rows.find((i) => i.channelId === r.channel && i.appId === id) : undefined;
        return row ? [row.personId] : [];
      }),
    );
    const near = persons.filter((p) => about.has(p));
    if (persons.length > 1 && near.length) persons = near;
    return {
      matches: persons
        .map((person) => this.match(person, rows, hits, ask, ownApp))
        .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())),
    };
  }

  // The apps a person is on, and the one to write on: the one the agent named; else the task's own; else where they last
  // talked with the owner or the companion; else the only one they have.
  private match(
    person: string,
    rows: readonly IdentityRow[],
    hits: readonly IdentityRow[],
    ask: ResolveAsk,
    ownApp?: ChatApp,
  ): Match {
    const mine = rows.filter((i) => i.personId === person);
    const spot = (i: IdentityRow): Spot => ({ app: this.appOfRow(i), channel: i.channelId, id: i.appId });
    // of several in one app: one in the task's own channel, else the one talked with last, else the first
    const newest = (list: readonly IdentityRow[]): IdentityRow | undefined =>
      [...list].sort(
        (a, b) => Number(b.channelId === ask.own) - Number(a.channelId === ask.own) || b.lastMs - a.lastMs,
      )[0];
    const where = (app: ChatApp): IdentityRow[] => mine.filter((i) => this.appOfRow(i) === app);
    let pick: IdentityRow | undefined;
    let via: Via | null = null;
    if (ask.on) {
      pick = newest(where(ask.on));
      via = pick ? 'on' : null;
    } else if (ownApp && where(ownApp).length) {
      pick = newest(where(ownApp));
      via = 'task';
    } else {
      const talked = mine.filter((i) => i.lastMs > 0).sort((a, b) => b.lastMs - a.lastMs)[0];
      if (talked) {
        pick = talked;
        via = 'last';
      } else if (new Set(mine.map((i) => this.appOfRow(i))).size === 1) {
        pick = newest(hits.filter((i) => i.personId === person)) ?? newest(mine);
        via = 'only';
      }
    }
    return {
      person,
      name: this.nameOfPerson(mine) ?? person,
      apps: mine.map(spot),
      pick: pick ? spot(pick) : null,
      via,
    };
  }
}
