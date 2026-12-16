// The channel lifecycle: every way out of every state the design's table lists, nothing else (an illegal move throws),
// retries capped at RETRY_CAP with their backoff, and a persisted snapshot that carries on where it left off.
import { describe, expect, test } from 'bun:test';
import type { ChannelState } from '@agentlab/core/channels';
import {
  backoffMs,
  IllegalMove,
  Lifecycle,
  MAX_BACKOFF_MS,
  RETRY_CAP,
  type ChannelEvent,
} from '#backend/src/features/channels/machine.ts';

// How to reach each state from a new channel.
const PATHS: Record<ChannelState, ChannelEvent[]> = {
  unconfigured: [],
  connecting: [{ type: 'SECRETS_SET' }],
  pairing: [{ type: 'SECRETS_SET' }, { type: 'PAIRING_NEEDED' }],
  live: [{ type: 'SECRETS_SET' }, { type: 'CONNECTED' }],
  offline: [{ type: 'SECRETS_SET' }, { type: 'DROPPED' }],
  failed: [{ type: 'SECRETS_SET' }, { type: 'FATAL', reason: 'token_revoked' }],
  paused: [{ type: 'PAUSE' }],
  removing: [{ type: 'REMOVE' }],
  removed: [{ type: 'REMOVE' }, { type: 'CLEANED' }],
};

function at(state: ChannelState): Lifecycle {
  const life = new Lifecycle(null);
  for (const e of PATHS[state]) life.send(e);
  expect(life.state).toBe(state);
  return life;
}

// The design's table: state -> event -> the state it leads to.
const TABLE: Record<ChannelState, [ChannelEvent, ChannelState][]> = {
  unconfigured: [
    [{ type: 'SECRETS_SET' }, 'connecting'],
    [{ type: 'PAUSE' }, 'paused'],
    [{ type: 'REMOVE' }, 'removing'],
  ],
  connecting: [
    [{ type: 'CONNECTED' }, 'live'],
    [{ type: 'PAIRING_NEEDED' }, 'pairing'],
    [{ type: 'DROPPED' }, 'offline'],
    [{ type: 'FATAL', reason: 'intents_missing' }, 'failed'],
    [{ type: 'SECRETS_CLEARED' }, 'unconfigured'],
    [{ type: 'PAUSE' }, 'paused'],
    [{ type: 'REMOVE' }, 'removing'],
  ],
  pairing: [
    [{ type: 'PAIRED' }, 'connecting'],
    [{ type: 'DROPPED' }, 'offline'],
    [{ type: 'FATAL', reason: 'banned' }, 'failed'],
    [{ type: 'PAUSE' }, 'paused'],
    [{ type: 'REMOVE' }, 'removing'],
  ],
  live: [
    [{ type: 'DROPPED' }, 'offline'],
    [{ type: 'LOGGED_OUT' }, 'pairing'],
    [{ type: 'FATAL', reason: 'locked' }, 'failed'],
    [{ type: 'PAUSE' }, 'paused'],
    [{ type: 'REMOVE' }, 'removing'],
  ],
  offline: [
    [{ type: 'RETRY' }, 'connecting'],
    [{ type: 'RESTART' }, 'connecting'],
    [{ type: 'PAUSE' }, 'paused'],
    [{ type: 'REMOVE' }, 'removing'],
  ],
  failed: [
    [{ type: 'SECRETS_SET' }, 'connecting'],
    [{ type: 'RESTART' }, 'connecting'],
    [{ type: 'PAUSE' }, 'paused'],
    [{ type: 'REMOVE' }, 'removing'],
  ],
  paused: [
    [{ type: 'RESUME', configured: true }, 'connecting'],
    [{ type: 'RESUME', configured: false }, 'unconfigured'],
    [{ type: 'REMOVE' }, 'removing'],
  ],
  removing: [[{ type: 'CLEANED' }, 'removed']],
  removed: [],
};

const EVERY: ChannelEvent[] = [
  { type: 'SECRETS_SET' },
  { type: 'SECRETS_CLEARED' },
  { type: 'CONNECTED' },
  { type: 'PAIRING_NEEDED' },
  { type: 'PAIRED' },
  { type: 'DROPPED' },
  { type: 'LOGGED_OUT' },
  { type: 'FATAL', reason: 'token_revoked' },
  { type: 'RETRY' },
  { type: 'GIVE_UP' },
  { type: 'RESTART' },
  { type: 'PAUSE' },
  { type: 'RESUME', configured: true },
  { type: 'REMOVE' },
  { type: 'CLEANED' },
];

describe('every move in the table', () => {
  for (const [from, moves] of Object.entries(TABLE) as [ChannelState, [ChannelEvent, ChannelState][]][]) {
    for (const [event, to] of moves) {
      test(`${from} --${event.type}--> ${to}`, () => {
        expect(at(from).send(event)).toBe(to);
      });
    }
  }
});

describe('nothing outside the table', () => {
  for (const [from, moves] of Object.entries(TABLE) as [ChannelState, [ChannelEvent, ChannelState][]][]) {
    const legal = new Set(moves.map(([e]) => e.type));
    if (from === 'offline') legal.add('GIVE_UP'); // legal once retries reach the cap (below)
    for (const event of EVERY.filter((e) => !legal.has(e.type))) {
      test(`${from} has no way out on ${event.type}`, () => {
        const life = at(from);
        expect(() => life.send(event)).toThrow(IllegalMove);
        expect(life.state).toBe(from);
      });
    }
  }
});

test('retries count up to the cap, then only giving up is left, with retries_exhausted as the reason', () => {
  const life = at('offline');
  expect(() => life.send({ type: 'GIVE_UP' })).toThrow(IllegalMove);
  for (let n = 1; n <= RETRY_CAP; n++) {
    life.send({ type: 'RETRY' });
    expect(life.context.retries).toBe(n);
    life.send({ type: 'DROPPED' });
  }
  expect(() => life.send({ type: 'RETRY' })).toThrow(IllegalMove);
  expect(life.send({ type: 'GIVE_UP' })).toBe('failed');
  expect(life.context.reason).toBe('retries_exhausted');
  expect(life.send({ type: 'RESTART' })).toBe('connecting');
  expect(life.context).toEqual({ retries: 0, reason: null });
});

test('connecting again resets the retries; a fatal error keeps its typed reason until the person acts', () => {
  const life = at('offline');
  life.send({ type: 'RETRY' });
  life.send({ type: 'CONNECTED' });
  expect(life.context.retries).toBe(0);
  life.send({ type: 'FATAL', reason: 'token_revoked' });
  expect(life.context.reason).toBe('token_revoked');
  life.send({ type: 'SECRETS_SET' });
  expect(life.context.reason).toBeNull();
});

test('backoff doubles from 5 seconds to at most 5 minutes', () => {
  expect(backoffMs(1)).toBe(5_000);
  expect(backoffMs(2)).toBe(10_000);
  expect(backoffMs(RETRY_CAP)).toBe(MAX_BACKOFF_MS);
});

test('each move is persisted, and a machine made from that snapshot carries on in the same state', () => {
  let saved: unknown = null;
  const life = new Lifecycle(null, (s) => {
    saved = s;
  });
  life.send({ type: 'SECRETS_SET' });
  life.send({ type: 'DROPPED' });
  life.send({ type: 'RETRY' });
  life.send({ type: 'DROPPED' });
  const again = new Lifecycle(JSON.parse(JSON.stringify(saved)));
  expect(again.state).toBe('offline');
  expect(again.context.retries).toBe(1);
  expect(again.send({ type: 'RETRY' })).toBe('connecting');
  expect(again.context.retries).toBe(2);
});
