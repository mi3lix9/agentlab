import { describe, expect, test } from 'bun:test';
import type { CheckVerdict } from '@agentlab/core/watch';
import {
  CLAIM_STATES,
  claimChecked,
  claimMachine,
  claimSettled,
  claimWaiting,
  freshClaim,
  moveClaim,
  restoreClaim,
  type ClaimContext,
  type ClaimEvent,
  type ClaimState,
} from '#backend/src/features/watches/claim.machine.ts';
import { brokeBy, verdictOf } from '#backend/src/features/watches/utils/claims.ts';

const checked = (verdict: CheckVerdict, why = 'payment_failed is flat', at = 1): ClaimEvent => ({
  type: 'checked',
  verdict,
  why,
  evidence: [{ label: 'q', url: 'https://logs.example.com/q/1' }],
  at,
});

const EVENTS: ClaimEvent[] = [
  { type: 'arm' },
  { type: 'unobservable', why: 'it changes an email template' },
  { type: 'unconfirmable', why: 'the old tables are gone' },
  { type: 'set_aside' },
  { type: 'restore' },
  checked('unclear'),
  { type: 'unconfirmed', detail: 'no check saw it working' },
  { type: 'report', text: 'the flag is off' },
];

const MATRIX: [ClaimState, Partial<Record<ClaimEvent['type'], ClaimState>>][] = [
  ['proposed', { arm: 'watching', unobservable: 'set_aside' }],
  [
    'watching',
    { checked: 'watching', unconfirmed: 'not_confirmed', unobservable: 'set_aside', unconfirmable: 'set_aside' },
  ],
  ['confirmed', { checked: 'confirmed' }],
  ['not_confirmed', { report: 'not_confirmed' }],
  ['failing', { checked: 'failing', cleared: 'watching', report: 'failing' }],
  // a claim waiting for traffic is checked again (unclear stays, so the matrix's event does) and can be set aside
  ['not_observable', { checked: 'not_observable', unconfirmable: 'set_aside', set_aside: 'set_aside' }],
  ['set_aside', { restore: 'not_observable' }],
];

const at = (state: ClaimState, ctx: Partial<ClaimContext> = {}) =>
  restoreClaim(state, { ...freshClaim().context, ...ctx });

// A released claim through these checks' verdicts.
const through = (...verdicts: CheckVerdict[]) =>
  verdicts.reduce(
    (s, v, i) => moveClaim(s, checked(v, `check ${i + 1}`, i + 1)),
    moveClaim(freshClaim(), { type: 'arm' }),
  );

describe('the claim machine', () => {
  test('it knows every state it keeps, and the matrix tries each', () => {
    expect(new Set(Object.keys(claimMachine.config.states ?? {}))).toEqual(new Set(CLAIM_STATES));
    expect(new Set(MATRIX.map(([s]) => s))).toEqual(new Set(CLAIM_STATES));
  });

  for (const [state, allowed] of MATRIX) {
    test(`${state}: takes only its events, each to its state`, () => {
      for (const event of EVENTS) {
        const target = allowed[event.type];
        if (target) expect([event.type, moveClaim(at(state), event).value]).toEqual([event.type, target]);
        else expect(() => moveClaim(at(state), event)).toThrow(`a claim ${state} cannot take ${event.type}`);
      }
    });
  }
});

describe('a claim’s checks', () => {
  test('two checks in a row that saw it working confirm it; one between them that couldn’t tell starts over', () => {
    expect(through('working').value).toBe('watching');
    expect(through('working', 'working').value).toBe('confirmed');
    expect(through('working', 'unclear', 'working').value).toBe('watching');
    const s = through('working', 'working');
    expect([s.context.verdict, s.context.checkedAt, s.context.detail, s.context.evidence.length]).toEqual([
      'working',
      2,
      'check 2',
      1,
    ]);
  });

  test('a check that saw it not working fails it, even once confirmed', () => {
    expect(through('not_working').value).toBe('failing');
    expect(through('working', 'working', 'unclear', 'not_working').value).toBe('failing');
    expect(through('not_working', 'working').value).toBe('failing'); // a failing claim stays failing
  });

  test('three checks in a row that couldn’t tell: it can’t be checked', () => {
    expect(through('unclear', 'unclear').value).toBe('watching');
    expect(through('unclear', 'unclear', 'working', 'unclear').value).toBe('watching');
    const s = through('unclear', 'unclear', 'unclear');
    expect([s.value, s.context.detail]).toEqual(['not_observable', 'check 3']);
  });

  test('the window ending first: not confirmed, with why; the model’s look is kept', () => {
    const s = moveClaim(through('unclear'), { type: 'unconfirmed', detail: 'no check saw it working' });
    expect([s.value, s.context.detail]).toEqual(['not_confirmed', 'no check saw it working']);
    expect(moveClaim(s, { type: 'report', text: 'the flag is off' }).context.report).toBe('the flag is off');
  });
});

describe('a claim waiting for traffic', () => {
  const waiting = () => through('unclear', 'unclear', 'unclear');

  test('it is checked again, and stays while nothing uses it', () => {
    const s = waiting();
    expect(claimWaiting(s.value, s.context)).toBe(true);
    expect(claimChecked(s.value, s.context)).toBe(true);
    expect(claimSettled(s.value, s.context)).toBe(false);
    const still = moveClaim(s, checked('unclear', 'no requests yet', 4));
    expect([still.value, still.context.detail, claimWaiting(still.value, still.context)]).toEqual([
      'not_observable',
      'no requests yet',
      true,
    ]);
  });

  test('traffic moves it on: one working check starts its confirming, two confirm it, a bad one fails it', () => {
    const one = moveClaim(waiting(), checked('working', 'first requests', 4));
    expect([one.value, one.context.working]).toEqual(['watching', 1]);
    expect(moveClaim(one, checked('working', 'again', 5)).value).toBe('confirmed');
    expect(moveClaim(waiting(), checked('not_working', 'errors', 4)).value).toBe('failing');
  });

  test('a claim stored as not observable before waiting existed waits for traffic too, and each check moves it on', () => {
    const old = () => at('not_observable', { unclear: 0, detail: 'the old tables are dropped' });
    expect([claimWaiting(old().value, old().context), claimChecked(old().value, old().context)]).toEqual([true, true]);
    expect(moveClaim(old(), checked('working', 'used', 4)).value).toBe('watching');
    expect(moveClaim(old(), checked('not_working', 'errors', 4)).value).toBe('failing');
    expect(moveClaim(old(), checked('unclear', 'no requests', 4)).value).toBe('not_observable');
    const aside = moveClaim(old(), { type: 'unconfirmable', why: 'the old tables are dropped, nothing to compare' });
    expect([aside.value, aside.context.aside]).toEqual(['set_aside', 'unconfirmable']);
  });
});

describe('a claim set aside', () => {
  test('the planner or a check that says no data source can ever show it sets it aside by itself, with why', () => {
    const planned = moveClaim(freshClaim(), { type: 'unobservable', why: 'the old tables are dropped' });
    expect([planned.value, planned.context.aside, planned.context.detail]).toEqual([
      'set_aside',
      'unconfirmable',
      'the old tables are dropped',
    ]);
    const seen = moveClaim(through('unclear'), { type: 'unconfirmable', why: 'the evidence is gone' });
    expect([seen.value, seen.context.aside, seen.context.detail]).toEqual([
      'set_aside',
      'unconfirmable',
      'the evidence is gone',
    ]);
    const late = moveClaim(through('unclear', 'unclear', 'unclear'), { type: 'unconfirmable', why: 'only in code' });
    expect([late.value, late.context.aside]).toEqual(['set_aside', 'unconfirmable']);
    expect(claimChecked(seen.value, seen.context)).toBe(false);
    expect(claimSettled(seen.value, seen.context)).toBe(true);
  });

  test('a confirmed or failing claim can’t be set aside: traffic already showed it', () => {
    expect(() => moveClaim(through('working', 'working'), { type: 'unconfirmable', why: 'x' })).toThrow();
    expect(() => moveClaim(through('not_working'), { type: 'unconfirmable', why: 'x' })).toThrow();
  });

  test('the owner sets one waiting for traffic aside, and puts it back waiting', () => {
    const waiting = through('unclear', 'unclear', 'unclear');
    const aside = moveClaim(waiting, { type: 'set_aside' });
    expect([aside.value, aside.context.aside]).toEqual(['set_aside', 'owner']);
    const back = moveClaim(aside, { type: 'restore' });
    expect([back.value, back.context.aside, claimWaiting(back.value, back.context)]).toEqual([
      'not_observable',
      '',
      true,
    ]);
    // one still being judged isn't waiting for traffic: nothing to set aside yet
    expect(() => moveClaim(through('unclear'), { type: 'set_aside' })).toThrow();
  });

  test('an unconfirmable claim the owner brings back waits for traffic like any other', () => {
    const planned = moveClaim(freshClaim(), { type: 'unobservable', why: 'only in code' });
    const back = moveClaim(planned, { type: 'restore' });
    expect([back.value, back.context.aside, claimWaiting(back.value, back.context)]).toEqual([
      'not_observable',
      '',
      true,
    ]);
    expect(moveClaim(back, checked('working', 'used')).value).toBe('watching');
  });
});

describe('the verdict', () => {
  test('verified, partly or didn’t work, from the claims and what broke', () => {
    expect(verdictOf(['confirmed', 'confirmed'], false)).toBe('verified');
    expect(verdictOf([], false)).toBe('verified');
    expect(verdictOf(['confirmed', 'not_confirmed'], false)).toBe('partly');
    expect(verdictOf(['confirmed', 'not_observable'], false)).toBe('partly');
    expect(verdictOf(['confirmed', 'failing'], false)).toBe('failed');
    expect(verdictOf(['confirmed', 'set_aside'], false)).toBe('verified'); // a claim set aside is left out
    expect(verdictOf(['set_aside'], false)).toBe('partly'); // nothing left was confirmed
    expect(verdictOf(['confirmed'], true)).toBe('failed');
  });

  test('something broke unless triage found it wasn’t this PR or was noise; a claim’s own hit is its claim', () => {
    expect(brokeBy([{ claim: '', fixContext: null }])).toBe(true);
    expect(
      brokeBy([
        { claim: '', fixContext: { verdict: 'not_ours' } },
        { claim: '', fixContext: { verdict: 'noise' } },
      ]),
    ).toBe(false);
    expect(brokeBy([{ claim: 'gift', fixContext: null }])).toBe(false);
  });
});
