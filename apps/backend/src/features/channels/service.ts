// The person's channels, run: an actor per channel, applied live from what the cluster says (a new channel starts, a
// removed one stops, an attach, detach or move changes routing at once without reconnecting; a companion that leaves
// gives up its threads there). Attachments a channel can't take (a second companion or a trigger word on a bot channel;
// on a shared one a trigger word for two companions, two defaults) are refused before anything changes. What is applied
// is kept in channels.db, which is where the service starts from.
import { Context, Effect, Layer } from 'effect';
import { set, withLogger } from 'evlog/effect';
import { jobKey, type Channel, type ChannelSetting, type ChannelStatus } from '@agentlab/core/channels';
import type { ChatApp } from '@agentlab/core/chat-apps';
import type { Worker } from 'bullmq';
import { ChannelsActorService } from './actor.service.ts';
import { ChannelRefused } from './errors.ts';
import { ChannelsRepository } from './repository.ts';
import { ChannelsRuntimeService } from './runtime.service.ts';
import { ChannelsSettingsService } from './settings.service.ts';
import type { ChannelActor } from './utils/channel-actor.ts';
import { invalid } from './utils/invalid.ts';
import type { SettingChange } from '@agentlab/core/channel-settings';

export class ChannelsService extends Context.Service<
  ChannelsService,
  {
    readonly actors: ReadonlyMap<string, ChannelActor>;
    // the channels last applied (channels.db), started
    readonly start: () => Effect.Effect<void, ChannelRefused>;
    // the person's channels as the cluster now has them: refused whole when invalid, else applied
    readonly apply: (list: readonly Channel[]) => Effect.Effect<void, ChannelRefused>;
    readonly get: (id: string) => Effect.Effect<ChannelActor, ChannelRefused>;
    // every channel's state, or only those `companion` is attached to
    readonly list: (companion?: string) => ChannelStatus[];
    readonly settings: (companion?: string) => ChannelSetting[];
    // the owner's change of a companion's home or paused; the companion is told of its settings at once
    readonly setting: (
      companion: string,
      app: ChatApp,
      change: SettingChange,
      by: string,
    ) => Effect.Effect<void, ChannelRefused>;
    readonly stop: () => Effect.Effect<void>;
  }
>()('agentlab/channels/ChannelsService', {
  make: Effect.gen(function* make() {
    const runtime = yield* ChannelsRuntimeService;
    const channels = yield* ChannelsRepository;
    const settings = yield* ChannelsSettingsService;
    const opener = yield* ChannelsActorService;
    const actors = new Map<string, ChannelActor>();
    const workers = new Map<string, Map<string, Worker>>(); // channel -> companion -> its send worker

    // what went wrong in an actor or a worker, as the refusal the caller sees
    const refusal = (error: unknown): ChannelRefused =>
      error instanceof ChannelRefused ? error : ChannelRefused.of(String(error));
    const awaited = <T>(run: () => Promise<T>): Effect.Effect<T, ChannelRefused> =>
      Effect.tryPromise({ try: run, catch: refusal });

    // a send worker for each companion attached to the channel now, and none for one detached
    const sendWorkers = (actor: ChannelActor): Effect.Effect<void, ChannelRefused> =>
      Effect.gen(function* syncing() {
        const make = runtime.worker;
        if (!make) return;
        const id = actor.channel.id;
        const mine = workers.get(id) ?? new Map<string, Worker>();
        workers.set(id, mine);
        const attached = new Set(actor.channel.attach.map((a) => a.companion));
        for (const [companion, w] of mine) {
          if (attached.has(companion)) continue;
          yield* awaited(() => w.close());
          mine.delete(companion);
        }
        for (const companion of attached) if (!mine.has(companion)) mine.set(companion, make(actor, companion));
      });

    const drop = (id: string): Effect.Effect<void, ChannelRefused> =>
      Effect.gen(function* dropping() {
        for (const w of workers.get(id)?.values() ?? []) yield* awaited(() => w.close());
        workers.delete(id);
        yield* awaited(async () => actors.get(id)?.stop());
        actors.delete(id);
      });

    const applied = (list: readonly Channel[]): Effect.Effect<void, ChannelRefused> =>
      Effect.gen(function* applying() {
        const why = invalid(list);
        if (why) return yield* Effect.fail(ChannelRefused.of(why));
        for (const c of list) {
          const had = actors.get(c.id);
          if (had && had.channel.app !== c.app)
            return yield* Effect.fail(ChannelRefused.of(`${c.id} is a ${had.channel.app} channel, not ${c.app}`));
        }
        const wanted = new Set(list.map((c) => c.id));
        for (const [id, actor] of actors) {
          if (wanted.has(id)) continue;
          if (actor.life.can({ type: 'REMOVE' })) yield* awaited(() => actor.control('REMOVE'));
          yield* drop(id);
        }
        // a channel no actor ran (left in channels.db by an older service) goes with all its rows
        for (const id of channels.sync(list, Date.now()))
          runtime.log.warn(`${id} is no longer a channel: its rows are deleted`);
        for (const c of list) {
          const had = actors.get(c.id);
          if (had) {
            const attachedBefore = JSON.stringify(had.channel.attach);
            had.channel = c; // routing, policy and identity read it at each event
            yield* sendWorkers(had);
            if (JSON.stringify(c.attach) !== attachedBefore) void had.tellDirectory(true); // a new companion learns it
            continue;
          }
          const actor = opener.open(c);
          actors.set(c.id, actor);
          yield* sendWorkers(actor);
          yield* awaited(() => actor.start());
        }
        yield* settings.seed();
      });

    const apply = (list: readonly Channel[]): Effect.Effect<void, ChannelRefused> =>
      applied(list).pipe(
        Effect.catchDefect((defect) => Effect.fail(refusal(defect))),
        Effect.tap(() => set({ channels: { count: list.length } })),
        withLogger('channels.apply'),
      );

    // each of the companion's attachments knows its settings, in its own words
    const told = async (companion: string): Promise<void> => {
      for (const s of settings.list(companion)) {
        const key = jobKey(s.channel, 'setting', String(s.home), String(s.paused), String(Date.now()));
        await runtime.sink
          .deliver(
            companion,
            { kind: 'setting', channel: s.channel, home: s.home, paused: s.paused, features: s.features },
            key,
          )
          .catch((error: unknown) => {
            runtime.log.warn(`telling ${companion} its settings failed:`, String(error));
          });
      }
    };

    return {
      actors,
      start: () => apply(channels.all()),
      apply,
      get: (id) => {
        const actor = actors.get(id);
        return actor ? Effect.succeed(actor) : Effect.fail(ChannelRefused.of(`no channel ${id}`));
      },
      list: (companion) =>
        [...actors.values()]
          .filter((a) => !companion || a.channel.attach.some((x) => x.companion === companion))
          .map((a) => a.status()),
      settings: (companion) => settings.list(companion),
      setting: (companion, app, change, by) =>
        settings.change(companion, app, change, by).pipe(Effect.flatMap(() => Effect.promise(() => told(companion)))),
      stop: () => Effect.forEach([...actors.keys()], drop, { discard: true }).pipe(Effect.orDie),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(ChannelsRepository.layer, ChannelsSettingsService.layer, ChannelsActorService.layer)),
  );
}
