// What the companion's other parts ask of a conversation: what it can be asked to do, what it is and where it stands, the
// head its thread opens with and where that thread goes. The threads kept current in the owner's DM (open, update) need
// the chat apps and are in utils/threads.ts.
import { Context, Effect, Layer } from 'effect';
import { capabilities, type Subject } from './utils/capabilities.ts';
import { head } from './utils/head.ts';
import { placement } from './utils/placement.ts';
import { view } from './utils/view.ts';

export class ConversationsService extends Context.Service<
  ConversationsService,
  {
    // what a conversation with these facts can be asked to do (the hub offers an action only when this says yes)
    readonly capabilities: typeof capabilities;
    // the head a thread opens with, whatever the kind of conversation
    readonly head: typeof head;
    // where what the owner reads about a conversation goes
    readonly placement: typeof placement;
    // what a conversation is and where it stands: one read model for the hub, the digest and Needs you
    readonly view: typeof view;
  }
>()('agentlab/conversations/ConversationsService', {
  make: Effect.sync(() => ({ capabilities, head, placement, view })),
}) {
  static readonly layer = Layer.effect(ConversationsService, ConversationsService.make);
}

export type { Subject };
