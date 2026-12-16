// What the companion keeps of its chats' states in companion.db. What state a chat should be in, and when it is put there,
// is utils/rule.ts and utils/manager.ts; this is where it is stored.
import { Context, Effect, Layer } from 'effect';
import { serve } from '@/core/companion-runtime.ts';
import { ChatStateRepository, type ChatStates } from './repository.ts';

export class ChatStateService extends Context.Service<ChatStateService, ChatStates>()(
  'agentlab/chat-state/ChatStateService',
  {
    make: Effect.gen(function* make() {
      const repo = yield* ChatStateRepository;
      return { ...repo };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ChatStateRepository.layer));
}

serve(() => ChatStateService.layer);
