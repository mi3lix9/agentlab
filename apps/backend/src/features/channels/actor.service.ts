// Opens the actor of a channel (utils/channel-actor.ts), on the service's runtime and the repositories' shapes.
import { Context, Effect, Layer } from 'effect';
import type { Channel } from '@agentlab/core/channels';
import { ChannelsConversationsService } from './conversations.service.ts';
import { ChannelsPeopleService } from './people.service.ts';
import { ChannelsPoliciesRepository } from './policies.repository.ts';
import { ChannelsRepository } from './repository.ts';
import { ChannelsRuntimeService } from './runtime.service.ts';
import { ChannelsSpoolService } from './spool.service.ts';
import { ChannelsStoreRepository } from './store.repository.ts';
import { ChannelActor, type ActorDeps } from './utils/channel-actor.ts';

export class ChannelsActorService extends Context.Service<
  ChannelsActorService,
  { readonly open: (channel: Channel) => ChannelActor }
>()('agentlab/channels/ChannelsActorService', {
  make: Effect.gen(function* make() {
    const deps: ActorDeps = {
      ...(yield* ChannelsRuntimeService),
      channels: yield* ChannelsRepository,
      conversations: yield* ChannelsConversationsService,
      policies: yield* ChannelsPoliciesRepository,
      store: yield* ChannelsStoreRepository,
      spool: yield* ChannelsSpoolService,
      people: yield* ChannelsPeopleService,
    };
    return { open: (channel) => new ChannelActor(channel, deps) };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        ChannelsRepository.layer,
        ChannelsConversationsService.layer,
        ChannelsPoliciesRepository.layer,
        ChannelsStoreRepository.layer,
        ChannelsSpoolService.layer,
        ChannelsPeopleService.layer,
      ),
    ),
  );
}
