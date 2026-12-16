// What the channels tests share: an in-memory channels.db made the way the service makes it, and the repositories an
// actor works with, built over it.
import { Effect, Layer, type Context } from 'effect';
import type { Channel } from '@agentlab/core/channels';
import {
  ChannelsController,
  ChannelsConversationsService,
  ChannelsDatabaseService,
  ChannelsPeopleService,
  ChannelsPoliciesRepository,
  ChannelsRepository,
  ChannelsRuntimeService,
  ChannelsService,
  ChannelsSpoolService,
  ChannelsStoreRepository,
  type ActorDeps,
  type Runtime,
} from '#backend/src/features/channels/index.ts';
import { Database, MIGRATIONS, type Db } from '#backend/src/core/database.ts';
import { Runner } from '#backend/src/core/runner.ts';

export interface Memory {
  db: Db;
  close: () => void;
}

// channels.db at `path` ('' : in memory) as the service opens it; `migrations`: tests start from older ones.
export const openChannels = (path: string, migrations: string = MIGRATIONS.channels, now: number = Date.now()) =>
  Effect.runSync(Effect.flatMap(ChannelsDatabaseService.make, (database) => database.open(path, migrations, now)));

// channels.db in memory, at the current schema.
export function openMemory(): Memory {
  const { db, close } = openChannels('');
  return { db, close };
}

type Repos = Pick<ActorDeps, 'channels' | 'conversations' | 'policies' | 'store' | 'people'>;

export function reposOf(db: Db): Repos {
  const layer = Layer.mergeAll(
    ChannelsRepository.layer,
    ChannelsConversationsService.layer,
    ChannelsPoliciesRepository.layer,
    ChannelsStoreRepository.layer,
    ChannelsPeopleService.layer,
  ).pipe(Layer.provide(Database.layer(db)));
  return Effect.runSync(
    Effect.gen(function* repos() {
      return {
        channels: yield* ChannelsRepository,
        conversations: yield* ChannelsConversationsService,
        policies: yield* ChannelsPoliciesRepository,
        store: yield* ChannelsStoreRepository,
        people: yield* ChannelsPeopleService,
      } satisfies Repos;
    }).pipe(Effect.provide(layer)),
  );
}

export function depsOf(db: Db, runtime: Runtime): ActorDeps {
  return { ...runtime, ...reposOf(db), spool: Effect.runSync(ChannelsSpoolService.make) };
}

export interface Features {
  service: Context.Service.Shape<typeof ChannelsService>;
  controller: Context.Service.Shape<typeof ChannelsController>;
}

// The service and its controller over channels.db and the runtime, as main builds them.
export function featuresOf(db: Db, runtime: Runtime): Features {
  const services = Effect.gen(function* services() {
    return { service: yield* ChannelsService, controller: yield* ChannelsController };
  });
  const layer = Layer.mergeAll(ChannelsService.layer, ChannelsController.layer).pipe(
    Layer.provide(Layer.mergeAll(Database.layer(db), ChannelsRuntimeService.layer(runtime), Runner.layer(Effect))),
  );
  return Effect.runSync(services.pipe(Effect.provide(layer)));
}

// The rows a channel's threads, policies and settings hang on (what the service writes when it applies the channel).
export function seedChannel(deps: Pick<ActorDeps, 'channels'>, channel: Channel): void {
  deps.channels.sync([channel], Date.now());
}
