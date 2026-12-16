// What the service remembers about conversations: which companion owns a thread (later messages and presses there go to
// it), when someone last wrote in one (the safety floor), and the watch buttons it posted itself (it signs the person's
// press of one of those only).
import { Context, Effect, Layer } from 'effect';
import { ChannelsConversationsRepository } from './conversations.repository.ts';

export const BUTTON_KEPT_MS = 30 * 86_400_000; // a watch button older than this is not signed (a watch runs a week at most)

export interface PostedButton {
  action: string;
  value: string;
}

const hashOf = (b: PostedButton): string =>
  new Bun.CryptoHasher('sha256').update(`${b.action}\n${b.value}`).digest('hex');

export class ChannelsConversationsService extends Context.Service<
  ChannelsConversationsService,
  {
    readonly ownerOf: (channel: string, conversation: string, thread: string) => string | null;
    readonly own: (channel: string, conversation: string, thread: string, companion: string) => void;
    // someone wrote to the channel in this conversation
    readonly heard: (channel: string, conversation: string, atMs?: number) => void;
    readonly contactedSince: (channel: string, conversation: string, sinceMs: number) => boolean;
    // the watch buttons the service just posted on a message
    readonly posted: (channel: string, conversation: string, ts: string, buttons: readonly PostedButton[]) => void;
    // whether the service posted this exact button on that message
    readonly postedHere: (channel: string, conversation: string, ts: string, button: PostedButton) => boolean;
  }
>()('agentlab/channels/ChannelsConversationsService', {
  make: Effect.gen(function* make() {
    const repo = yield* ChannelsConversationsRepository;
    return {
      ownerOf: (channel, conversation, thread) => repo.threadOwner(channel, conversation, thread),
      own: (channel, conversation, thread, companion) => {
        repo.ownThread(channel, conversation, thread, companion, Date.now());
      },
      heard: (channel, conversation, atMs = Date.now()) => {
        repo.contact(channel, conversation, atMs);
      },
      contactedSince: (channel, conversation, sinceMs) => repo.contactedSince(channel, conversation, sinceMs),
      posted: (channel, conversation, ts, buttons) => {
        const at = Date.now();
        repo.dropButtonsBefore(at - BUTTON_KEPT_MS);
        for (const b of buttons) repo.addButton(channel, conversation, ts, hashOf(b), at);
      },
      postedHere: (channel, conversation, ts, button) => {
        const at = repo.buttonAt(channel, conversation, ts, hashOf(button));
        return at !== undefined && at >= Date.now() - BUTTON_KEPT_MS;
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ChannelsConversationsRepository.layer));
}
