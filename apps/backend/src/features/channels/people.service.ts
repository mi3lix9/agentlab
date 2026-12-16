// The person's people list, kept in channels.db (utils/people.ts has the rules): read from each channel's address book,
// matched, asked by their companions whom a name means, and changed by the owner on the hub's People page.
import { Context, Effect, Layer } from 'effect';
import { ChannelsPeopleRepository } from './people.repository.ts';
import { PeopleList } from './utils/people.ts';

export class ChannelsPeopleService extends Context.Service<ChannelsPeopleService, PeopleList>()(
  'agentlab/channels/ChannelsPeopleService',
  {
    make: Effect.gen(function* make() {
      return new PeopleList(yield* ChannelsPeopleRepository);
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ChannelsPeopleRepository.layer));
}
