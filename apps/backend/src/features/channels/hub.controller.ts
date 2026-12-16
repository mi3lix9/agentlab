// The Channels page's routes: the person's chat-app connections, and the changes to them.
import { CHANNEL_ID } from '@agentlab/core/names';
import { Context, Effect, Layer } from 'effect';
import { route, type Route } from '@/features/display/index.ts';
import { channelAct, channelAdd, channelsPage, peopleAct, peoplePage } from './utils/screens.ts';

export class ChannelsHubController extends Context.Service<
  ChannelsHubController,
  { readonly routes: readonly Route[] }
>()('agentlab/channels/ChannelsHubController', {
  make: Effect.sync(() => ({
    routes: [
      // the viewer's chat-app channels (others' app and state for an admin); the screens scope each
      route('GET', '/api/channels', 'page.channels', (v) => channelsPage(v)),
      // a channel is its owner's alone: the screens refuse anyone else, admins included
      route('POST', '/api/channels', 'page.channels', (v, _m, b) => channelAdd(v, b)),
      // the viewer's people across their apps: theirs alone, an admin's included
      route('GET', '/api/people', 'page.channels', (v, _m, q) =>
        peoplePage(v, typeof q.find === 'string' ? q.find : ''),
      ),
      route('POST', '/api/people', 'page.channels', (v, _m, b) => peopleAct(v, b)),
      route(
        'POST',
        `/api/channels/(${CHANNEL_ID.source.slice(1, -1)})/(secret|pause|resume|restart|whatsapp-link|remove|attach|detach|move|label)`,
        'page.channels',
        (v, m, b) => channelAct(v, m[0] ?? '', m[1] ?? '', b),
      ),
    ],
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
