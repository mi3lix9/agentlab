// The chat adapters' own record machines (a WhatsApp call's status messages, a Telegram guest reply), model-based: each
// is walked once, and the moves it has are exactly the table of allowed moves the hand-made table class held before
// they became XState machines.
import { describe, expect, test } from 'bun:test';
import { statesOf } from '@agentlab/platform/utils/machine';
import { GUEST } from '@agentlab/platform/chat/telegram/machines';
import { CALL_STATUS, STATUS_DUE } from '@agentlab/platform/chat/whatsapp/machines';
import { expectRefusals, sorted, targets, walk, type Moves } from '#tests/support/machine-model.ts';

// the old tables: state -> the states it could move to
const OLD = {
  'call-status': { working: ['done', 'in_t3', 'answer', 'moved'], done: [], in_t3: [], answer: [], moved: [] },
  'status-due': { due: ['sent', 'off'], sent: ['off'], off: [] },
  'guest-reply': {
    held: ['held', 'shown', 'answered', 'moved'],
    shown: ['held', 'answered', 'moved'],
    answered: ['held', 'moved'],
    moved: [],
  },
};

// the events each machine names: state -> event -> where it goes
const EVENTS: Record<string, Moves> = {
  'call-status': {
    working: { finish: 'done', to_t3: 'in_t3', answer: 'answer', move: 'moved' },
    done: {},
    in_t3: {},
    answer: {},
    moved: {},
  },
  'status-due': { due: { send: 'sent', call_off: 'off' }, sent: { call_off: 'off' }, off: {} },
  'guest-reply': {
    held: { hold: 'held', show: 'shown', answer: 'answered', move: 'moved' },
    shown: { hold: 'held', answer: 'answered', move: 'moved' },
    answered: { hold: 'held', move: 'moved' },
    moved: {},
  },
};

describe.each([CALL_STATUS, STATUS_DUE, GUEST])('the $id machine', (machine) => {
  const moves = walk(machine);
  const old = OLD[machine.id as keyof typeof OLD];

  test('it names the states the old table did, and its moves are exactly the old ones', () => {
    expect(statesOf(machine).sort()).toEqual(Object.keys(old).sort());
    expect(targets(moves)).toEqual(sorted(old));
  });

  test('its events go where they should', () => {
    expect(moves).toEqual(EVENTS[machine.id] ?? {});
  });

  test('every other event is refused, and a state it does not name is too', () => {
    expectRefusals(machine, moves);
  });
});
