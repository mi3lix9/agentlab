// What every adapter's fake (its fake.ts) gives the adapter contract suite (test/contract.test.ts) and the channels
// service's tests: a transport wired to a fake of its app, a way to make the owner write to it, and what the app got.
import type { ChannelContext, Transport } from './contract.ts';

export interface FakeChannel {
  transport: Transport; // connected, its owner known
  ownerChat: string; // where the owner writes to it: their DM with the bot, or their self chat
  ownerWrites(text: string): Promise<void>; // through the transport's receive path, its handlers run
  sent(): string[]; // the texts the app received from it, in order
}

export type MakeFakeChannel = (ctx: ChannelContext) => Promise<FakeChannel>;
