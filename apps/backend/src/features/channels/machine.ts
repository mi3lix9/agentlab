// A channel's lifecycle (design section 1): where its connection is, why it failed, how many retries it has had. Every
// move is an event; an event the state has no way out for throws (IllegalMove), never silently does nothing. The
// snapshot is persisted after each move (channels.db), so a restart carries on in the same state, except that an
// offline channel connects at once with its retries reset.
import { backoffMs as backoff } from '@agentlab/platform/utils/backoff';
import { assign, createActor, setup, type SnapshotFrom } from 'xstate';
import { FailReason, type ChannelState } from '@agentlab/core/channels';
import { z } from 'zod';

export const RETRY_CAP = 8;
export const MAX_BACKOFF_MS = 5 * 60_000;

// Wait before retry n (1-based): 5 s doubling, at most 5 minutes.
export const backoffMs = (retry: number): number => backoff(retry, { baseMs: 5_000, capMs: MAX_BACKOFF_MS });

export type ChannelEvent =
  | { type: 'SECRETS_SET' }
  | { type: 'SECRETS_CLEARED' }
  | { type: 'CONNECTED' }
  | { type: 'PAIRING_NEEDED' }
  | { type: 'PAIRED' }
  | { type: 'DROPPED' }
  | { type: 'LOGGED_OUT' }
  | { type: 'FATAL'; reason: Exclude<FailReason, 'retries_exhausted'> }
  | { type: 'RETRY' }
  | { type: 'GIVE_UP' }
  | { type: 'RESTART' }
  | { type: 'PAUSE' }
  | { type: 'RESUME'; configured: boolean }
  | { type: 'REMOVE' }
  | { type: 'CLEANED' };

export const ChannelContext = z.looseObject({
  retries: z.number(), // retries since it was last live
  reason: FailReason.nullable(), // why it is `failed`
});
export type ChannelContext = z.infer<typeof ChannelContext>;

// What channels.db keeps of a channel's machine (XState's persisted snapshot).
export const ChannelPersisted = z.looseObject({
  status: z.string(),
  value: z.string(),
  context: ChannelContext,
  historyValue: z.record(z.string(), z.unknown()),
  children: z.record(z.string(), z.unknown()),
});
export type ChannelPersisted = z.infer<typeof ChannelPersisted>;

const PAUSE = { target: 'paused', actions: 'clear' } as const;
const REMOVE = { target: 'removing' } as const;
const FATAL = { target: 'failed', actions: 'fail' } as const;

export const channelMachine = setup({
  types: { context: {} as ChannelContext, events: {} as ChannelEvent },
  guards: {
    underCap: ({ context }) => context.retries < RETRY_CAP,
    atCap: ({ context }) => context.retries >= RETRY_CAP,
    configured: ({ event }) => event.type === 'RESUME' && event.configured,
  },
  actions: {
    clear: assign({ retries: 0, reason: null }),
    retry: assign({ retries: ({ context }) => context.retries + 1 }),
    fail: assign({ reason: ({ event }) => (event.type === 'FATAL' ? event.reason : null) }),
    exhausted: assign({ reason: 'retries_exhausted' as const }),
  },
}).createMachine({
  id: 'channel',
  initial: 'unconfigured',
  context: { retries: 0, reason: null },
  states: {
    unconfigured: { on: { SECRETS_SET: 'connecting', PAUSE, REMOVE } },
    connecting: {
      on: {
        CONNECTED: { target: 'live', actions: 'clear' },
        PAIRING_NEEDED: 'pairing',
        DROPPED: 'offline',
        FATAL,
        SECRETS_CLEARED: { target: 'unconfigured', actions: 'clear' },
        PAUSE,
        REMOVE,
      },
    },
    pairing: { on: { PAIRED: 'connecting', DROPPED: 'offline', FATAL, PAUSE, REMOVE } },
    live: { on: { DROPPED: 'offline', LOGGED_OUT: 'pairing', FATAL, PAUSE, REMOVE } },
    offline: {
      on: {
        RETRY: { guard: 'underCap', target: 'connecting', actions: 'retry' },
        RESTART: { target: 'connecting', actions: 'clear' }, // a fresh start: the service's or the person's
        GIVE_UP: { guard: 'atCap', target: 'failed', actions: 'exhausted' },
        PAUSE,
        REMOVE,
      },
    },
    failed: {
      on: {
        SECRETS_SET: { target: 'connecting', actions: 'clear' },
        RESTART: { target: 'connecting', actions: 'clear' },
        PAUSE,
        REMOVE,
      },
    },
    paused: {
      on: { RESUME: [{ guard: 'configured', target: 'connecting' }, { target: 'unconfigured' }], REMOVE },
    },
    removing: { on: { CLEANED: 'removed' } },
    removed: { type: 'final' },
  },
});

export type ChannelSnapshot = SnapshotFrom<typeof channelMachine>;

export class IllegalMove extends Error {
  constructor(from: string, event: string) {
    super(`a channel in ${from} has no way out on ${event}`);
    this.name = 'IllegalMove';
  }
}

// A channel's machine, from its persisted snapshot (or new), with each move checked and persisted.
export class Lifecycle {
  private readonly actor;
  private readonly onMove: (persisted: ChannelPersisted) => void;

  constructor(persisted: unknown, onMove: (persisted: ChannelPersisted) => void = () => undefined) {
    this.actor = createActor(channelMachine, persisted ? { snapshot: persisted as ChannelSnapshot } : {});
    this.actor.start();
    this.onMove = onMove;
  }

  get state(): ChannelState {
    return this.actor.getSnapshot().value;
  }

  get context(): ChannelContext {
    return this.actor.getSnapshot().context;
  }

  can(event: ChannelEvent): boolean {
    return this.actor.getSnapshot().can(event);
  }

  send(event: ChannelEvent): ChannelState {
    if (!this.can(event)) throw new IllegalMove(this.state, event.type);
    this.actor.send(event);
    this.onMove(ChannelPersisted.parse(this.actor.getPersistedSnapshot()));
    return this.state;
  }

  stop(): void {
    this.actor.stop();
  }
}
