// channels.db's channels and their attachments: reads and writes only. bun:sqlite answers at once, so the methods
// return values, not effects; the services decide what is allowed. The person's channels as the cluster says them are
// diffed in: a channel the cluster no longer lists is deleted (its rows go with it, by cascade), an attachment it no
// longer lists likewise (its threads and policy go), and what stays keeps what the owner set on it (home, paused, features) and
// what the service learnt (snapshot, app owner).
import { and, asc, eq, inArray } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import type { WhatsappLink, Attachment, Channel, ChannelSetting } from '@agentlab/core/channels';
import type { ChatApp } from '@agentlab/core/chat-apps';
import { Database, type Db } from '@/core/database.ts';
import type { ChannelPersisted } from './machine.ts';
import {
  attachmentAccess,
  attachmentFeatures,
  attachments,
  attachmentTriggers,
  channels,
  whatsappLinks,
  type AttachmentRow,
} from './schema.ts';
import { channelsOf, group, keyOf, linkOf, linkRow, settingsOf } from './utils/rows.ts';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export class ChannelsRepository extends Context.Service<
  ChannelsRepository,
  {
    readonly all: () => Channel[];
    readonly get: (id: string) => Channel | undefined;
    // the cluster's channels diffed in; the ids of those no longer listed, deleted with all their rows
    readonly sync: (list: readonly Channel[], atMs: number) => string[];
    readonly snapshotOf: (id: string) => ChannelPersisted | null | undefined;
    readonly saveSnapshot: (id: string, snapshot: ChannelPersisted, atMs: number) => void;
    readonly settings: (companion?: string) => ChannelSetting[];
    // the owner's feature values on one attachment, by feature key
    readonly featuresOf: (channel: string, companion: string) => Record<string, unknown>;
    // where the companion's apps are: every attachment of its on a channel of `app`
    readonly attachedOn: (companion: string, app: ChatApp) => { channel: string; home: boolean; paused: boolean }[];
    // the one home of a companion: `app`'s attachments become home, its others stop being
    readonly makeHome: (companion: string, app: ChatApp, by: string, atMs: number) => void;
    readonly setPaused: (companion: string, app: ChatApp, paused: boolean, by: string, atMs: number) => void;
    // the feature's value on every attachment of the companion on a channel of `app`
    readonly setFeature: (
      companion: string,
      app: ChatApp,
      feature: string,
      value: unknown,
      by: string,
      atMs: number,
    ) => void;
    // the owner's id on the app as the transport learnt it ('' : none)
    readonly appOwner: (id: string) => string;
    readonly learnOwner: (id: string, owner: string) => void;
    readonly link: (id: string) => WhatsappLink | null;
    readonly setLink: (id: string, link: WhatsappLink | null) => void;
  }
>()('agentlab/channels/ChannelsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    const of = (channel: string, companion: string) =>
      and(eq(attachments.channelId, channel), eq(attachments.companionId, companion));

    // The channels (one, or all) with each one's attachments.
    const loadChannels = (id?: string): Channel[] => {
      const rows = db
        .select()
        .from(channels)
        .where(id ? eq(channels.id, id) : undefined)
        .orderBy(asc(channels.id))
        .all();
      if (!rows.length) return [];
      const ids = rows.map((r) => r.id);
      return channelsOf(rows, {
        attached: group(
          db
            .select()
            .from(attachments)
            .where(inArray(attachments.channelId, ids))
            .orderBy(asc(attachments.companionId))
            .all(),
          (a) => a.channelId,
        ),
        triggers: group(
          db
            .select()
            .from(attachmentTriggers)
            .where(inArray(attachmentTriggers.channelId, ids))
            .orderBy(asc(attachmentTriggers.position))
            .all(),
          (t) => keyOf(t.channelId, t.companionId),
        ),
        access: group(
          db
            .select()
            .from(attachmentAccess)
            .where(inArray(attachmentAccess.channelId, ids))
            .orderBy(asc(attachmentAccess.userId))
            .all(),
          (a) => keyOf(a.channelId, a.companionId),
        ),
      });
    };

    // The channel's attachment rows (their settings included) of the companion on channels of `app`.
    const attachmentsOf = (companion: string, app: string): AttachmentRow[] =>
      db
        .select({ a: attachments })
        .from(attachments)
        .innerJoin(channels, eq(channels.id, attachments.channelId))
        .where(and(eq(attachments.companionId, companion), eq(channels.app, app as never)))
        .all()
        .map((r) => r.a);

    const syncAttachment = (tx: Tx, channelId: string, a: Attachment, atMs: number): void => {
      const values = { name: a.name, isDefault: a.default, hooks: a.hooks, updatedMs: atMs };
      tx.insert(attachments)
        .values({ channelId, companionId: a.companion, ...values })
        .onConflictDoUpdate({ target: [attachments.channelId, attachments.companionId], set: values })
        .run();
      tx.delete(attachmentTriggers)
        .where(and(eq(attachmentTriggers.channelId, channelId), eq(attachmentTriggers.companionId, a.companion)))
        .run();
      tx.delete(attachmentAccess)
        .where(and(eq(attachmentAccess.channelId, channelId), eq(attachmentAccess.companionId, a.companion)))
        .run();
      a.triggers.forEach((word, position) => {
        tx.insert(attachmentTriggers)
          .values({ channelId, companionId: a.companion, position, word })
          .onConflictDoNothing()
          .run();
      });
      for (const userId of a.access)
        tx.insert(attachmentAccess).values({ channelId, companionId: a.companion, userId }).onConflictDoNothing().run();
    };

    return {
      all: () => loadChannels(),
      get: (id) => loadChannels(id)[0],
      sync: (list, atMs) =>
        db.transaction((tx) => {
          const wanted = new Set(list.map((c) => c.id));
          const gone = tx
            .select({ id: channels.id })
            .from(channels)
            .all()
            .map((r) => r.id)
            .filter((id) => !wanted.has(id));
          for (const id of gone) tx.delete(channels).where(eq(channels.id, id)).run();
          for (const c of list) {
            const values = { app: c.app, ownerId: c.owner, label: c.label, updatedMs: atMs };
            tx.insert(channels)
              .values({ id: c.id, ...values })
              .onConflictDoUpdate({ target: channels.id, set: values })
              .run();
            const companions = new Set(c.attach.map((a) => a.companion));
            const left = tx
              .select({ companion: attachments.companionId })
              .from(attachments)
              .where(eq(attachments.channelId, c.id))
              .all();
            for (const { companion } of left)
              if (!companions.has(companion))
                tx.delete(attachments)
                  .where(and(eq(attachments.channelId, c.id), eq(attachments.companionId, companion)))
                  .run();
            for (const a of c.attach) syncAttachment(tx, c.id, a, atMs);
          }
          return gone;
        }),
      snapshotOf: (id) => db.select({ s: channels.snapshot }).from(channels).where(eq(channels.id, id)).get()?.s,
      saveSnapshot: (id, snapshot, atMs) => {
        db.update(channels).set({ snapshot, updatedMs: atMs }).where(eq(channels.id, id)).run();
      },
      settings: (companion) =>
        settingsOf(
          db
            .select({ a: attachments, app: channels.app })
            .from(attachments)
            .innerJoin(channels, eq(channels.id, attachments.channelId))
            .where(companion ? eq(attachments.companionId, companion) : undefined)
            .orderBy(asc(attachments.channelId), asc(attachments.companionId))
            .all(),
          group(
            db
              .select()
              .from(attachmentFeatures)
              .where(companion ? eq(attachmentFeatures.companionId, companion) : undefined)
              .orderBy(asc(attachmentFeatures.feature))
              .all(),
            (f) => keyOf(f.channelId, f.companionId),
          ),
        ),
      featuresOf: (channel, companion) =>
        Object.fromEntries(
          db
            .select({ feature: attachmentFeatures.feature, value: attachmentFeatures.value })
            .from(attachmentFeatures)
            .where(and(eq(attachmentFeatures.channelId, channel), eq(attachmentFeatures.companionId, companion)))
            .all()
            .map((f) => [f.feature, f.value]),
        ),
      attachedOn: (companion, app) =>
        attachmentsOf(companion, app).map((a) => ({ channel: a.channelId, home: a.home, paused: a.paused })),
      makeHome: (companion, app, by, atMs) => {
        db.transaction((tx) => {
          const on = new Set(attachmentsOf(companion, app).map((a) => a.channelId));
          for (const a of tx.select().from(attachments).where(eq(attachments.companionId, companion)).all())
            tx.update(attachments)
              .set({ home: on.has(a.channelId), settingBy: by, updatedMs: atMs })
              .where(of(a.channelId, companion))
              .run();
        });
      },
      setPaused: (companion, app, paused, by, atMs) => {
        for (const a of attachmentsOf(companion, app))
          db.update(attachments)
            .set({ paused, settingBy: by, updatedMs: atMs })
            .where(of(a.channelId, companion))
            .run();
      },
      setFeature: (companion, app, feature, value, by, atMs) => {
        db.transaction((tx) => {
          for (const a of attachmentsOf(companion, app)) {
            const row = { value, settingBy: by, updatedMs: atMs };
            tx.insert(attachmentFeatures)
              .values({ channelId: a.channelId, companionId: companion, feature, ...row })
              .onConflictDoUpdate({
                target: [attachmentFeatures.channelId, attachmentFeatures.companionId, attachmentFeatures.feature],
                set: row,
              })
              .run();
          }
        });
      },
      appOwner: (id) => db.select({ o: channels.appOwner }).from(channels).where(eq(channels.id, id)).get()?.o ?? '',
      learnOwner: (id, owner) => {
        db.update(channels)
          .set({ appOwner: owner || null })
          .where(eq(channels.id, id))
          .run();
      },
      link: (id) => linkOf(db.select().from(whatsappLinks).where(eq(whatsappLinks.channelId, id)).get()),
      setLink: (id, link) => {
        if (!link) {
          db.delete(whatsappLinks).where(eq(whatsappLinks.channelId, id)).run();
          return;
        }
        const row = linkRow(id, link);
        db.insert(whatsappLinks).values(row).onConflictDoUpdate({ target: whatsappLinks.channelId, set: row }).run();
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
