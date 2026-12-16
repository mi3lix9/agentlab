// The companion's record machines, model-based: each is walked once (every state, every event it names), and the moves
// it has are exactly the table of allowed moves the hand-made table class held before they became XState machines.
import { describe, expect, test } from 'bun:test';
import type { ItemKind } from '@agentlab/core/companion-model';
import { statesOf } from '@agentlab/platform/utils/machine';
import { expectRefusals, sorted, targets, walk, type Moves } from '#tests/support/machine-model.ts';
import {
  ASK,
  ATTACHMENT,
  COPY,
  DECISION,
  DRAFT,
  ITEM,
  itemEvent,
  POLL,
  RETRY,
  STATES,
} from '#backend/src/features/tasks/machine.ts';

// the old tables: state -> the states it could move to
const OLD = {
  draft: {
    pending: ['posted', 'discarded'],
    posted: ['revising'],
    revising: ['editing'],
    editing: ['posted'],
    discarded: [],
  },
  decision: {
    waiting: ['deciding'],
    deciding: ['approved', 'declined', 'stale', 'failed'],
    approved: [],
    declined: [],
    stale: [],
    failed: [],
  },
  ask: { pending: ['approved', 'declined'], approved: [], declined: [] },
  attachment: { ready: ['sent', 'failed', 'withheld'], held: [], sent: [], failed: [], withheld: [] },
  retry: { idle: ['waiting'], waiting: ['sent', 'idle'], sent: ['idle'] },
  poll: { open: ['closed'], closed: [] },
  copy: {
    copied: ['edited', 'deleted'],
    edited: ['edited', 'deleted'],
    deleted: [],
    failed: ['copied', 'failed', 'deleted'],
  },
};

// each kind's old table
const OLD_ITEM: Record<ItemKind, Record<string, string[]>> = {
  in: { received: [] },
  final: { sent: [], silent: [] },
  message: {
    received: ['awaiting_owner', 'approved', 'sent', 'refused', 'replaced', 'failed', 'dry_run'],
    awaiting_owner: ['approved', 'sent', 'rejected', 'replaced', 'failed'],
    approved: ['sent', 'failed'],
    sent: [],
    refused: [],
    rejected: [],
    replaced: [],
    failed: [],
    dry_run: [],
  },
  edit: {
    received: ['awaiting_owner', 'approved', 'sent', 'refused', 'replaced', 'failed'],
    awaiting_owner: ['approved', 'sent', 'rejected', 'replaced', 'failed'],
    approved: ['sent', 'failed'],
    sent: [],
    refused: [],
    rejected: [],
    replaced: [],
    failed: [],
  },
  approval: {
    received: ['awaiting_owner', 'approved', 'refused', 'replaced'],
    awaiting_owner: ['approved', 'rejected', 'replaced', 'withdrawn'],
    approved: [],
    rejected: [],
    replaced: [],
    withdrawn: [],
    refused: [],
  },
  credential: {
    received: ['awaiting_owner', 'sent', 'refused', 'failed'],
    awaiting_owner: ['sent', 'rejected', 'failed', 'lost'],
    sent: [],
    rejected: [],
    refused: [],
    failed: [],
    lost: [],
  },
  poll_change: { received: ['applied', 'refused'], applied: [], refused: [] },
  review: { received: ['applied', 'refused'], applied: [], refused: [] },
};

// the events each machine names: state -> event -> where it goes
const EVENTS: Record<string, Moves> = {
  draft: {
    pending: { post: 'posted', discard: 'discarded' },
    posted: { revise: 'revising' },
    revising: { edit: 'editing' },
    editing: { post: 'posted', keep: 'posted' },
    discarded: {},
  },
  decision: {
    waiting: { take: 'deciding' },
    deciding: { approve: 'approved', decline: 'declined', stale: 'stale', fail: 'failed' },
    approved: {},
    declined: {},
    stale: {},
    failed: {},
  },
  ask: { pending: { approve: 'approved', decline: 'declined' }, approved: {}, declined: {} },
  attachment: {
    ready: { send: 'sent', fail: 'failed', withhold: 'withheld' },
    held: {},
    sent: {},
    failed: {},
    withheld: {},
  },
  retry: { idle: { wait: 'waiting' }, waiting: { send: 'sent', cancel: 'idle' }, sent: { settle: 'idle' } },
  poll: { open: { close: 'closed' }, closed: {} },
  copy: {
    copied: { edit: 'edited', delete: 'deleted' },
    edited: { edit: 'edited', delete: 'deleted' },
    deleted: {},
    failed: { copy: 'copied', fail: 'failed', delete: 'deleted' },
  },
};

const MACHINES = {
  draft: DRAFT,
  decision: DECISION,
  ask: ASK,
  attachment: ATTACHMENT,
  retry: RETRY,
  poll: POLL,
  copy: COPY,
};

describe.each(Object.entries(MACHINES))('the %s machine', (name, machine) => {
  const moves = walk(machine);
  const old = OLD[name as keyof typeof OLD];

  test('it names the states the old table did, and its moves are exactly the old ones', () => {
    expect(statesOf(machine).sort()).toEqual(Object.keys(old).sort());
    expect(targets(moves)).toEqual(sorted(old));
  });

  test('its events go where they should', () => {
    expect(moves).toEqual(EVENTS[name] ?? {});
  });

  test('every other event is refused, and a state it does not name is too', () => {
    expectRefusals(machine, moves);
  });
});

describe.each(Object.keys(OLD_ITEM) as ItemKind[])('the %s item machine', (kind) => {
  const machine = ITEM[kind];
  const moves = walk(machine);

  test("its states are the kind's, and its moves are exactly the old ones", () => {
    expect(statesOf(machine).sort()).toEqual([...STATES[kind]].sort());
    expect(targets(moves)).toEqual(sorted(OLD_ITEM[kind]));
  });

  test('every move has the event that names where it goes, and the rest are refused', () => {
    for (const on of Object.values(moves)) {
      for (const [type, to] of Object.entries(on)) expect(itemEvent(to as never).type).toBe(type as never);
    }
    expectRefusals(machine, moves);
  });
});

test('a received message can be replaced by a newer one, and a sent one cannot', () => {
  const moves = targets(walk(ITEM.message));
  expect(moves['received']).toContain('replaced');
  expect(moves['sent']).toEqual([]);
});

test('nothing moves an item to received or silent', () => {
  expect(() => itemEvent('received')).toThrow('no item moves to received');
  expect(() => itemEvent('silent')).toThrow('no item moves to silent');
});
