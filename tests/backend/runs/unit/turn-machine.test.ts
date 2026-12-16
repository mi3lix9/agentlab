// A chat's turn as a run follows it from what T3's database shows: what it reads becomes the turn's events.
import { describe, expect, test } from 'bun:test';
import {
  follow,
  freshTurn,
  observed,
  restoreTurn,
  saveTurn,
  turnStep,
  type Ended,
  type SavedTurn,
} from '#backend/src/features/runs/turn.machine.ts';

function seen(state: 'running' | 'none' | Ended, run: string, landed = false) {
  return { state, run, landed, gone: false };
}

function at(saved: Partial<SavedTurn> & Pick<SavedTurn, 'state'>) {
  return restoreTurn({ key: '', run: '', ...saved });
}

describe('what T3 shows becomes the turn', () => {
  test('the run it followed ends, under the same run id', () => {
    const running = at({ state: 'running', run: 'r1' });
    expect(observed(running, seen('finished', 'r1'))).toEqual([{ type: 'ended', run: 'r1', how: 'finished' }]);
    expect(saveTurn(follow(running, observed(running, seen('finished', 'r1'))))).toEqual({
      state: 'finished',
      key: '',
      run: 'r1',
    });
  });

  test('a settled turn sees nothing new in the same run, but a new run that ran and ended between two looks', () => {
    const finished = at({ state: 'finished', run: 'r1' });
    expect(observed(finished, seen('finished', 'r1'))).toEqual([]);
    expect(observed(finished, seen('owner_stopped', 'r2'))).toEqual([
      { type: 'ran', run: 'r2' },
      { type: 'ended', run: 'r2', how: 'owner_stopped' },
    ]);
  });

  test('an owed message lands, then its run is followed; one that ran and ended unseen still ends the turn', () => {
    const owed = at({ state: 'owed', key: 'k1', run: 'r1' });
    expect(saveTurn(follow(owed, observed(owed, seen('running', 'r2', true))))).toEqual({
      state: 'running',
      key: 'k1',
      run: 'r2',
    });
    expect(saveTurn(follow(owed, observed(owed, seen('finished', 'r2', true))))).toMatchObject({
      state: 'finished',
      run: 'r2',
    });
    expect(observed(owed, seen('finished', 'r1'))).toEqual([]); // its message made no run yet
  });

  test('a chat archived or deleted is gone, whatever else it shows', () => {
    expect(observed(freshTurn(), { state: 'running', run: 'r1', landed: false, gone: true })).toEqual([
      { type: 'gone' },
    ]);
  });

  test('a restart’s cut and an owner’s stop end it differently; only the owner’s nudge reaches a stopped turn', () => {
    const running = at({ state: 'running', run: 'r1' });
    const cut = follow(running, observed(running, seen('restart_cut', 'r1')));
    const stopped = follow(running, observed(running, seen('owner_stopped', 'r1')));
    expect([cut.value, stopped.value]).toEqual(['cut', 'owner_stopped']);
    expect(turnStep(cut, { type: 'owe', key: 'k2' })?.value).toBe('owed');
    expect(turnStep(stopped, { type: 'owe', key: 'k2' })).toBeUndefined();
    expect(turnStep(stopped, { type: 'nudge', key: 'k2' })?.value).toBe('owed');
  });
});
