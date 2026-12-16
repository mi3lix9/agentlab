// channels.db's people list: people, the identities each is made of, why two identities are one (links) and which the owner
// said are not (apart): reads and writes only; who is who is decided by people.service.ts.
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import type { Reason } from '@agentlab/core/people-match';
import { Database } from '@/core/database.ts';
import {
  attachmentAccess,
  channels,
  identities,
  policyAccess,
  personApart,
  persons,
  personLinks,
  type IdentityRow,
  type PersonLinkRow,
} from './schema.ts';

// One identity as an app's address book gives it.
export interface Listed {
  appId: string;
  name: string;
  phone: string;
  email: string;
  handle: string;
  aliases: string[];
}

export interface PairRow {
  aChannel: string;
  aId: string;
  bChannel: string;
  bId: string;
}

export interface NewLink extends PairRow {
  source: PersonLinkRow['source'];
  reason: Reason | 'owner';
}

export class ChannelsPeopleRepository extends Context.Service<
  ChannelsPeopleRepository,
  {
    readonly transaction: <T>(run: () => T) => T;
    readonly identities: () => IdentityRow[];
    readonly peopleIds: () => { id: string; createdMs: number }[];
    readonly links: () => PersonLinkRow[];
    readonly apart: () => PairRow[];
    // everyone given access on a channel, by the owner's list or a companion's own (their ids as the app hands them out)
    readonly allowed: () => { channel: string; user: string }[];
    // every channel's app and the owner's id on it (the owner's own number gives the default country code)
    readonly apps: () => { id: string; app: string; appOwner: string | null }[];
    // the channel's identities as its app lists them: each new one is its own person (`personId`: made for it), the old
    // ones are updated, the ones no longer listed are kept as not present; true when anything changed
    readonly list: (channel: string, listed: readonly Listed[], newPerson: () => string, nowMs: number) => boolean;
    readonly touch: (channel: string, id: string, atMs: number) => void;
    // the identities' people, as the groups say; people with no identity left are deleted
    readonly assign: (people: ReadonlyMap<string, readonly [channel: string, id: string][]>, nowMs: number) => void;
    // the matcher's links, replacing its last ones (what was seen and what the owner said stay)
    readonly replaceMatched: (links: readonly NewLink[], nowMs: number) => void;
    readonly addLink: (link: NewLink, nowMs: number) => void;
    readonly dropLinks: (pairs: readonly PairRow[], sources?: readonly PersonLinkRow['source'][]) => void;
    readonly addApart: (pair: PairRow, nowMs: number) => void;
    readonly dropApart: (pairs: readonly PairRow[]) => void;
  }
>()('agentlab/channels/ChannelsPeopleRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    const ordered = (p: PairRow): PairRow =>
      `${p.aChannel}\u0001${p.aId}` <= `${p.bChannel}\u0001${p.bId}`
        ? p
        : { aChannel: p.bChannel, aId: p.bId, bChannel: p.aChannel, bId: p.aId };
    const pairIs = (table: typeof personLinks | typeof personApart, p: PairRow) =>
      and(eq(table.aChannel, p.aChannel), eq(table.aId, p.aId), eq(table.bChannel, p.bChannel), eq(table.bId, p.bId));
    return {
      transaction: <T>(run: () => T): T => {
        let out: T | undefined;
        db.transaction(() => {
          out = run();
        });
        return out as T;
      },
      identities: () => db.select().from(identities).all(),
      peopleIds: () => db.select().from(persons).all(),
      links: () => db.select().from(personLinks).all(),
      apart: () => db.select().from(personApart).all(),
      allowed: () => [
        ...db
          .select({ channel: attachmentAccess.channelId, user: attachmentAccess.userId })
          .from(attachmentAccess)
          .all(),
        ...db.select({ channel: policyAccess.channelId, user: policyAccess.userId }).from(policyAccess).all(),
      ],
      apps: () => db.select({ id: channels.id, app: channels.app, appOwner: channels.appOwner }).from(channels).all(),
      list: (channel, listed, newPerson, nowMs) => {
        let changed = false;
        const had = new Map(
          db
            .select()
            .from(identities)
            .where(eq(identities.channelId, channel))
            .all()
            .map((r) => [r.appId, r]),
        );
        for (const l of listed) {
          const old = had.get(l.appId);
          const same =
            old &&
            old.present &&
            old.name === l.name &&
            old.phone === l.phone &&
            old.email === l.email &&
            old.handle === l.handle &&
            JSON.stringify(old.aliases) === JSON.stringify(l.aliases);
          if (same) continue;
          changed = true;
          if (old) {
            db.update(identities)
              .set({
                name: l.name,
                phone: l.phone,
                email: l.email,
                handle: l.handle,
                aliases: l.aliases,
                present: true,
              })
              .where(and(eq(identities.channelId, channel), eq(identities.appId, l.appId)))
              .run();
            continue;
          }
          const personId = newPerson();
          db.insert(persons).values({ id: personId, createdMs: nowMs }).run();
          db.insert(identities)
            .values({ channelId: channel, ...l, personId, present: true, lastMs: 0 })
            .run();
        }
        const listedIds = listed.map((l) => l.appId);
        const gone = db
          .update(identities)
          .set({ present: false })
          .where(
            and(
              eq(identities.channelId, channel),
              eq(identities.present, true),
              listedIds.length ? notInArray(identities.appId, listedIds) : undefined,
            ),
          )
          .run();
        return changed || gone.changes > 0;
      },
      touch: (channel, id, atMs) => {
        db.update(identities)
          .set({ lastMs: sql`max(${identities.lastMs}, ${atMs})` })
          .where(and(eq(identities.channelId, channel), eq(identities.appId, id)))
          .run();
      },
      assign: (groups, nowMs) => {
        const known = new Set(
          db
            .select({ id: persons.id })
            .from(persons)
            .all()
            .map((p) => p.id),
        );
        for (const [personId, members] of groups) {
          if (!known.has(personId)) db.insert(persons).values({ id: personId, createdMs: nowMs }).run();
          for (const [channelId, appId] of members) {
            db.update(identities)
              .set({ personId })
              .where(and(eq(identities.channelId, channelId), eq(identities.appId, appId)))
              .run();
          }
        }
        const used = db.select({ id: identities.personId }).from(identities).all();
        const ids = [...new Set(used.map((u) => u.id))];
        db.delete(persons)
          .where(ids.length ? notInArray(persons.id, ids) : undefined)
          .run();
      },
      replaceMatched: (links, nowMs) => {
        // what the matcher found goes; what was seen in use (sent-on, answered-on) and the owner's links stay
        db.delete(personLinks)
          .where(
            and(
              inArray(personLinks.source, ['certain', 'auto', 'suggested']),
              notInArray(personLinks.reason, ['sent-on', 'answered-on']),
            ),
          )
          .run();
        for (const l of links) {
          const pair = ordered(l);
          db.insert(personLinks)
            .values({ ...pair, source: l.source, reason: l.reason, atMs: nowMs })
            .onConflictDoNothing()
            .run();
        }
      },
      addLink: (link, nowMs) => {
        db.insert(personLinks)
          .values({ ...ordered(link), source: link.source, reason: link.reason, atMs: nowMs })
          .onConflictDoUpdate({
            target: [personLinks.aChannel, personLinks.aId, personLinks.bChannel, personLinks.bId],
            set: { source: link.source, reason: link.reason, atMs: nowMs },
          })
          .run();
      },
      dropLinks: (pairs, sources) => {
        for (const p of pairs) {
          db.delete(personLinks)
            .where(
              and(pairIs(personLinks, ordered(p)), sources ? inArray(personLinks.source, [...sources]) : undefined),
            )
            .run();
        }
      },
      addApart: (pair, nowMs) => {
        db.insert(personApart)
          .values({ ...ordered(pair), atMs: nowMs })
          .onConflictDoNothing()
          .run();
      },
      dropApart: (pairs) => {
        for (const p of pairs)
          db.delete(personApart)
            .where(pairIs(personApart, ordered(p)))
            .run();
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
