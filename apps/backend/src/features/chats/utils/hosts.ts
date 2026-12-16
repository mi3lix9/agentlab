// What the chats' services are given by whoever runs them: the hub's reads of an agent's Accounts app, and the agent's
// reads of the waits it keeps.
import type { Activity, WatchAsk, Watched } from '@agentlab/core/runtime';
import { Context } from 'effect';

// How busy an agent's chats are, from its Accounts app.
export type ActivityOf = (profile: string) => Promise<Activity>;

// The runs whose restart (the resumer's nudge) the agent's owner cancelled, from its Accounts app.
export type CancelledOf = (profile: string) => Promise<string[]>;

// What one ping poll reads of the agent's T3, from its Accounts app.
export type WatchOf = (profile: string, ask: WatchAsk) => Promise<Watched>;

export interface ActivityHostApi {
  readonly activityOf: ActivityOf;
  readonly cancelledOf: CancelledOf;
  readonly watchOf: WatchOf;
}

export class ChatsActivityHost extends Context.Service<ChatsActivityHost, ActivityHostApi>()(
  'agentlab/chats/ChatsActivityHost',
) {}

// The runs of a chat whose restart the owner cancelled.
export type Cancelled = (thread: string) => Promise<string[]>;

export class ChatsRuntimeHost extends Context.Service<ChatsRuntimeHost, { readonly cancelled: Cancelled }>()(
  'agentlab/chats/ChatsRuntimeHost',
) {}
