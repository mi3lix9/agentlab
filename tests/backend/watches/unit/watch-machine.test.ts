import { describe, expect, test } from 'bun:test';
import { HOUR_MS, MINUTE_MS } from '@agentlab/platform/utils/time';
import {
  FIX_WAIT_MS,
  freshWatch,
  MAX_HOURS,
  moveWatch,
  restoreWatch,
  WATCH_STATES,
  watchMachine,
  watchState,
  type WatchContext,
  type WatchEvent,
  type WatchState,
} from '#backend/src/features/watches/watch.machine.ts';

const T0 = 1_700_000_000_000;
const ENDS = T0 + 4 * HOUR_MS;

// One of each event, with payloads the guards let through where the state allows them.
const EVENTS: WatchEvent[] = [
  { type: 'mapped' },
  { type: 'repair' },
  { type: 'validated', confirm: false },
  { type: 'confirmed' },
  { type: 'no_signal', detail: 'nothing sees production' },
  { type: 'answered' },
  { type: 'signin_lost', server: 'logs', detail: 'refused' },
  { type: 'not_connected', server: 'logs', detail: 'gone' },
  { type: 'signed_in' },
  { type: 'failed', detail: 'a bug' },
  { type: 'retry' },
  { type: 'merged', sha: 'abc' },
  { type: 'released', at: T0 },
  { type: 'closed' },
  { type: 'aged' },
  { type: 'hit' },
  { type: 'triaged', open: false },
  { type: 'fix_over', open: false },
  { type: 'rolled_back', at: T0 + MINUTE_MS },
  { type: 'redeployed' },
  { type: 'window_over', at: ENDS },
  { type: 'extend', endsAt: ENDS + HOUR_MS },
  { type: 'close_window', at: T0 + HOUR_MS },
  { type: 'stop', by: 'the owner' },
];

const HOLDS = { signin_lost: 'needs_you', not_connected: 'needs_you', failed: 'needs_you', stop: 'stopped' } as const;
const RELEASED: Partial<WatchContext> = { merged: true, mergeSha: 'abc', releasedAt: T0, endsAt: ENDS };

// Each state, the context it is tried in, and where each event it takes leads; every other event is refused.
const MATRIX: [WatchState, Partial<WatchContext>, Partial<Record<WatchEvent['type'], WatchState>>][] = [
  [
    'mapping',
    {},
    {
      mapped: 'validating',
      no_signal: 'needs_you',
      merged: 'mapping',
      released: 'mapping',
      closed: 'expired',
      aged: 'expired',
      ...HOLDS,
    },
  ],
  [
    'validating',
    {},
    {
      repair: 'mapping',
      validated: 'armed',
      no_signal: 'needs_you',
      merged: 'validating',
      released: 'validating',
      closed: 'expired',
      aged: 'expired',
      ...HOLDS,
    },
  ],
  ['armed', {}, { merged: 'waiting_release', released: 'watching', closed: 'expired', aged: 'expired', ...HOLDS }],
  ['waiting_release', { merged: true }, { released: 'watching', aged: 'expired', ...HOLDS }],
  [
    'watching',
    RELEASED,
    {
      hit: 'hit',
      rolled_back: 'paused_rollback',
      window_over: 'done',
      extend: 'watching',
      close_window: 'watching',
      ...HOLDS,
    },
  ],
  [
    'hit',
    RELEASED,
    {
      triaged: 'watching',
      window_over: 'hit',
      extend: 'hit',
      close_window: 'hit',
      rolled_back: 'hit',
      redeployed: 'hit',
      ...HOLDS,
    },
  ],
  [
    'fixing',
    RELEASED,
    {
      fix_over: 'watching',
      hit: 'hit',
      window_over: 'fixing',
      extend: 'fixing',
      close_window: 'fixing',
      rolled_back: 'fixing',
      redeployed: 'fixing',
      ...HOLDS,
    },
  ],
  [
    'paused_rollback',
    RELEASED,
    {
      redeployed: 'watching',
      window_over: 'done',
      extend: 'paused_rollback',
      close_window: 'paused_rollback',
      ...HOLDS,
    },
  ],
  [
    'needs_you',
    { ...RELEASED, need: { kind: 'error', server: '', detail: 'x' }, resumeTo: 'watching' },
    {
      retry: 'watching',
      merged: 'needs_you',
      released: 'needs_you',
      rolled_back: 'needs_you',
      redeployed: 'needs_you',
      extend: 'needs_you',
      close_window: 'needs_you',
      window_over: 'done', // held on the owner when the window ends: it ends
      signin_lost: 'needs_you',
      not_connected: 'needs_you',
      failed: 'needs_you',
      stop: 'stopped',
    },
  ],
  ['done', RELEASED, {}],
  ['stopped', {}, {}],
  ['expired', {}, {}],
];

function at(state: WatchState, ctx: Partial<WatchContext> = {}) {
  return restoreWatch(state, { ...freshWatch(4).context, ...ctx });
}

function run(events: WatchEvent[], from = freshWatch(4)) {
  return events.reduce(moveWatch, from);
}

describe('the watch machine', () => {
  test('it knows every state it keeps, and the matrix tries each', () => {
    expect(new Set(Object.keys(watchMachine.config.states ?? {}))).toEqual(new Set(WATCH_STATES));
    expect(new Set(MATRIX.map(([s]) => s))).toEqual(new Set(WATCH_STATES));
  });

  for (const [state, ctx, allowed] of MATRIX) {
    test(`${state}: takes only its events, each to its state`, () => {
      for (const event of EVENTS) {
        const target = allowed[event.type];
        if (target) expect([event.type, watchState(moveWatch(at(state, ctx), event))]).toEqual([event.type, target]);
        else expect(() => moveWatch(at(state, ctx), event)).toThrow(`a watch ${state} cannot take ${event.type}`);
      }
    });
  }

  test('the happy path: mapped, validated, merged, released, the window ends: done', () => {
    const watching = run([
      { type: 'mapped' },
      { type: 'validated', confirm: false },
      { type: 'merged', sha: 'abc' },
      { type: 'released', at: T0 },
    ]);
    expect([watchState(watching), watching.context.endsAt, watching.context.mergeSha]).toEqual([
      'watching',
      ENDS,
      'abc',
    ]);
    expect(() => moveWatch(watching, { type: 'window_over', at: ENDS - 1 })).toThrow(); // not yet
    const done = moveWatch(watching, { type: 'window_over', at: ENDS });
    expect([watchState(done), done.status, done.context.why]).toEqual(['done', 'done', 'window over']);
  });

  test('a release seen while mapping goes straight to watching once validated', () => {
    const early = run([{ type: 'merged', sha: 'abc' }, { type: 'released', at: T0 }, { type: 'mapped' }]);
    expect(watchState(moveWatch(early, { type: 'validated', confirm: false }))).toBe('watching');
    const merged = run([{ type: 'merged', sha: 'abc' }, { type: 'mapped' }]);
    expect(watchState(moveWatch(merged, { type: 'validated', confirm: false }))).toBe('waiting_release');
  });

  test('a plan with something new waits for the owner: approved, it is looked over again, then as far along as the PR is', () => {
    const asked = moveWatch(run([{ type: 'mapped' }]), { type: 'validated', confirm: true });
    expect([watchState(asked), asked.context.need?.kind]).toEqual(['needs_you', 'confirm']);
    const approved = moveWatch(run([{ type: 'merged', sha: 'abc' }], asked), { type: 'confirmed' });
    expect(watchState(approved)).toBe('validating');
    expect(watchState(moveWatch(approved, { type: 'validated', confirm: false }))).toBe('waiting_release');
    expect(watchState(moveWatch(asked, { type: 'answered' }))).toBe('mapping'); // Change: mapped again with their words
    expect(() => moveWatch(asked, { type: 'retry' })).toThrow();
  });

  test('a confirm the owner has not answered cannot be skipped by a sign-in lost and back', () => {
    const asked = moveWatch(run([{ type: 'mapped' }]), { type: 'validated', confirm: true });
    for (const e of [
      { type: 'signin_lost', server: 'logs', detail: 'refused' },
      { type: 'not_connected', server: 'logs', detail: '' },
      { type: 'failed', detail: 'a bug' },
    ] as const)
      expect(() => moveWatch(asked, e)).toThrow();
    expect(() => moveWatch(asked, { type: 'signed_in' })).toThrow();
    expect(asked.context.need?.kind).toBe('confirm');
  });

  test('no watch is held for ever: the window ends one held on the owner, 7 days end one never released', () => {
    const held = moveWatch(at('watching', RELEASED), { type: 'signin_lost', server: 'logs', detail: 'refused' });
    expect(watchState(moveWatch(held, { type: 'window_over', at: ENDS }))).toBe('done');
    expect(() => moveWatch(held, { type: 'window_over', at: ENDS - 1 })).toThrow();
    for (const s of [run([]), run([{ type: 'mapped' }]), run([{ type: 'no_signal', detail: 'x' }])])
      expect(watchState(moveWatch(s, { type: 'aged' }))).toBe('expired');
    expect(() => moveWatch(held, { type: 'aged' })).toThrow(); // released: the window ends it, not the 7 days
  });

  test('a rollback during triage or a fix pauses it once that is over; a deploy with the PR again resumes it', () => {
    const hit = moveWatch(at('watching', RELEASED), { type: 'hit' });
    const noted = moveWatch(hit, { type: 'rolled_back', at: T0 + 10 * MINUTE_MS });
    expect([watchState(noted), noted.context.rollbackAt]).toEqual(['hit', T0 + 10 * MINUTE_MS]);
    const paused = moveWatch(noted, { type: 'triaged', open: false });
    expect(watchState(paused)).toBe('paused_rollback');
    expect(watchState(moveWatch(paused, { type: 'redeployed' }))).toBe('watching');
    const back = run([{ type: 'redeployed' }, { type: 'triaged', open: false }], noted);
    expect([watchState(back), back.context.rollbackAt]).toEqual(['watching', 0]);
  });

  test('nothing that can see production waits for the owner: an answer or a new connector explores again', () => {
    const none = run([{ type: 'no_signal', detail: 'nothing connected sees production' }]);
    expect([watchState(none), none.context.need]).toEqual([
      'needs_you',
      { kind: 'no_signal', server: '', detail: 'nothing connected sees production' },
    ]);
    expect(watchState(moveWatch(none, { type: 'answered' }))).toBe('mapping');
    expect(watchState(moveWatch(none, { type: 'signed_in' }))).toBe('mapping');
    expect(() => moveWatch(none, { type: 'confirmed' })).toThrow();
  });

  test('a lost sign-in holds it and the sign-in brings it back where it was, as far along as the PR is', () => {
    const watching = at('watching', RELEASED);
    const held = moveWatch(watching, { type: 'signin_lost', server: 'logs', detail: 'refresh refused' });
    expect([watchState(held), held.context.need?.server, held.context.resumeTo]).toEqual([
      'needs_you',
      'logs',
      'watching',
    ]);
    expect(watchState(moveWatch(held, { type: 'signed_in' }))).toBe('watching');
    expect(() => moveWatch(held, { type: 'retry' })).toThrow(); // retry is for errors
    const armed = moveWatch(at('armed'), { type: 'not_connected', server: 'errors', detail: '' });
    expect(watchState(moveWatch(armed, { type: 'signed_in' }))).toBe('armed');
    expect(watchState(run([{ type: 'merged', sha: 'a' }, { type: 'signed_in' }], armed))).toBe('waiting_release');
    expect(
      watchState(run([{ type: 'merged', sha: 'a' }, { type: 'released', at: T0 }, { type: 'signed_in' }], armed)),
    ).toBe('watching');
    const waiting = moveWatch(at('waiting_release', { merged: true }), { type: 'failed', detail: 'gh refused' });
    expect(watchState(moveWatch(waiting, { type: 'retry' }))).toBe('waiting_release');
    for (const from of ['mapping', 'validating', 'hit', 'fixing', 'paused_rollback'] as const) {
      const need = moveWatch(at(from, RELEASED), { type: 'failed', detail: 'x' });
      expect(watchState(moveWatch(need, { type: 'retry' }))).toBe(from);
    }
  });

  test('every hit wakes the model: there is no cap on wakes', () => {
    let s = at('watching', RELEASED);
    for (let i = 0; i < 5; i++) {
      s = moveWatch(s, { type: 'hit' });
      expect(watchState(s)).toBe('hit');
      s = moveWatch(s, { type: 'triaged', open: false });
    }
    expect([watchState(s), s.context.wakes]).toEqual(['watching', 5]);
  });

  test('every hit of ours opens its own fix, however many came before', () => {
    let s = at('watching', RELEASED);
    for (let i = 0; i < 3; i++) {
      s = run([{ type: 'hit' }, { type: 'triaged', open: true }], s);
      expect(watchState(s)).toBe('fixing');
      s = moveWatch(s, { type: 'fix_over', open: false });
    }
    expect(watchState(run([{ type: 'hit' }, { type: 'triaged', open: false }], s))).toBe('watching');
  });

  test('a new hit is triaged while a fix is in flight, and the watch goes back to fixing while one is still open', () => {
    const fixing = run([{ type: 'hit' }, { type: 'triaged', open: true }], at('watching', RELEASED));
    const woken = moveWatch(fixing, { type: 'hit' });
    expect([watchState(woken), woken.context.wakes]).toEqual(['hit', 2]);
    expect(watchState(moveWatch(woken, { type: 'triaged', open: true }))).toBe('fixing');
    expect(watchState(moveWatch(woken, { type: 'triaged', open: false }))).toBe('watching'); // the fix ended meanwhile
  });

  test('a fix that ends while another is still open leaves the watch in fixing', () => {
    const fixing = run([{ type: 'hit' }, { type: 'triaged', open: true }], at('watching', RELEASED));
    expect(() => moveWatch(fixing, { type: 'fix_over', open: true })).toThrow('cannot take fix_over');
    expect(fixing.can({ type: 'fix_over', open: true })).toBe(false);
    expect(watchState(moveWatch(fixing, { type: 'fix_over', open: false }))).toBe('watching');
  });

  test('production running a deploy without the PR holds a new hit in its row: no wake while fixing', () => {
    const fixing = run([{ type: 'hit' }, { type: 'triaged', open: true }], at('watching', RELEASED));
    const rolled = moveWatch(fixing, { type: 'rolled_back', at: T0 + 10 * MINUTE_MS });
    expect(rolled.can({ type: 'hit' })).toBe(false);
    expect(moveWatch(rolled, { type: 'redeployed' }).can({ type: 'hit' })).toBe(true);
  });

  test('one repair round for what a check couldn’t follow', () => {
    const repaired = run([{ type: 'mapped' }, { type: 'repair' }, { type: 'mapped' }]);
    expect([watchState(repaired), repaired.context.repairs]).toEqual(['validating', 1]);
    expect(() => moveWatch(repaired, { type: 'repair' })).toThrow();
  });

  test('the window: extended with no limit after release, and a window that ended during a fix ends the watch after it', () => {
    const watching = at('watching', RELEASED);
    // past 24 h, past a week: no cap on an extension
    for (const hours of [MAX_HOURS, MAX_HOURS + 1, 24 * 30]) {
      expect(moveWatch(watching, { type: 'extend', endsAt: T0 + hours * HOUR_MS }).context.endsAt).toBe(
        T0 + hours * HOUR_MS,
      );
    }
    expect(() => moveWatch(watching, { type: 'extend', endsAt: ENDS - MINUTE_MS })).toThrow(); // shorter is not an extension
    const fixing = run([{ type: 'hit' }, { type: 'triaged', open: true }, { type: 'window_over', at: ENDS }], watching);
    expect([watchState(fixing), fixing.context.windowOver]).toEqual(['fixing', true]);
    expect(watchState(moveWatch(fixing, { type: 'fix_over', open: false }))).toBe('done');
    const extended = run(
      [
        { type: 'extend', endsAt: ENDS + HOUR_MS },
        { type: 'fix_over', open: false },
      ],
      fixing,
    );
    expect(watchState(extended)).toBe('watching');
  });

  test('a usage limit’s wait moves the window out and is kept, and closing the window early needs it still ahead', () => {
    const watching = at('watching', RELEASED);
    const held = moveWatch(watching, { type: 'extend', endsAt: ENDS + 2 * HOUR_MS, limitUntil: T0 + HOUR_MS });
    expect([held.context.endsAt, held.context.limitUntil]).toEqual([ENDS + 2 * HOUR_MS, T0 + HOUR_MS]);
    // an owner's extension leaves the last limit as it was
    expect(moveWatch(held, { type: 'extend', endsAt: ENDS + 3 * HOUR_MS }).context.limitUntil).toBe(T0 + HOUR_MS);
    const closed = moveWatch(watching, { type: 'close_window', at: T0 + MINUTE_MS });
    expect(closed.context.endsAt).toBe(T0 + MINUTE_MS);
    expect(() => moveWatch(watching, { type: 'close_window', at: ENDS + MINUTE_MS })).toThrow(); // not earlier: refused
    expect(() => moveWatch(at('watching', { ...RELEASED, releasedAt: 0 }), { type: 'close_window', at: T0 })).toThrow();
  });

  test('a fix nobody answers holds the watch a day past the window at most: then it is done', () => {
    const fixing = run(
      [{ type: 'hit' }, { type: 'triaged', open: true }, { type: 'window_over', at: ENDS }],
      at('watching', RELEASED),
    );
    expect(watchState(moveWatch(fixing, { type: 'window_over', at: ENDS + FIX_WAIT_MS - 1 }))).toBe('fixing');
    const capped = moveWatch(fixing, { type: 'window_over', at: ENDS + FIX_WAIT_MS });
    expect([watchState(capped), capped.context.why]).toEqual(['done', 'the fix waited a day after the window']);
  });

  test('a rollback pauses it only after release, and a deploy with the PR again resumes it', () => {
    const paused = moveWatch(at('watching', RELEASED), { type: 'rolled_back', at: T0 + 10 * MINUTE_MS });
    expect([watchState(paused), paused.context.rollbackAt]).toEqual(['paused_rollback', T0 + 10 * MINUTE_MS]);
    expect(watchState(moveWatch(paused, { type: 'redeployed' }))).toBe('watching');
    expect(() => moveWatch(at('watching', {}), { type: 'rolled_back', at: T0 })).toThrow();
  });

  test('closed without merging expires it; once merged, a close changes nothing', () => {
    expect(run([{ type: 'closed' }]).context.why).toBe('closed without merging');
    expect(() => moveWatch(at('armed', { merged: true }), { type: 'closed' })).toThrow();
  });

  // Every running state held by every hold, with the step it ran ending before or after the owner resolves the hold:
  // the watch always gets to done (no dead end where a triage or fix that ended while held is lost).
  const RUNNING: [WatchState, Partial<WatchContext>, WatchEvent | null][] = [
    ['mapping', {}, null],
    ['validating', {}, null],
    ['armed', {}, null],
    ['waiting_release', { merged: true }, null],
    ['watching', RELEASED, null],
    ['hit', RELEASED, { type: 'triaged', open: true }],
    ['hit', RELEASED, { type: 'triaged', open: false }],
    ['fixing', RELEASED, { type: 'fix_over', open: false }],
    ['paused_rollback', { ...RELEASED, rollbackAt: T0 + MINUTE_MS }, null],
  ];
  const HELD: WatchEvent[] = [
    { type: 'signin_lost', server: 'logs', detail: 'refused' },
    { type: 'not_connected', server: 'logs', detail: 'gone' },
    { type: 'failed', detail: 'a bug' },
  ];
  // what the rest of the way sends, each when the state takes it
  const ONWARD: WatchEvent[] = [
    { type: 'mapped' },
    { type: 'validated', confirm: false },
    { type: 'merged', sha: 'abc' },
    { type: 'released', at: T0 },
    { type: 'triaged', open: false },
    { type: 'fix_over', open: false },
    { type: 'redeployed' },
    { type: 'window_over', at: ENDS },
  ];
  const onward = (s: ReturnType<typeof at>) => ONWARD.reduce((x, e) => (x.can(e) ? moveWatch(x, e) : x), s);
  for (const [state, ctx, step] of RUNNING)
    for (const hold of HELD)
      for (const when of step ? (['while held', 'after'] as const) : (['after'] as const))
        test(`${state} held by ${hold.type}${step ? `, its ${step.type} ending ${when}` : ''}: it gets to done`, () => {
          let s = moveWatch(at(state, ctx), hold);
          expect(watchState(s)).toBe('needs_you');
          if (step && when === 'while held') s = moveWatch(s, step);
          s = moveWatch(s, hold.type === 'failed' ? { type: 'retry' } : { type: 'signed_in' });
          if (step && when === 'after') s = moveWatch(s, step);
          expect(watchState(onward(s))).toBe('done');
        });

  test('a triage of ours that ended while held goes on to the fix once the hold is resolved', () => {
    let s = moveWatch(at('hit', RELEASED), { type: 'signin_lost', server: 'logs', detail: '' });
    s = moveWatch(s, { type: 'triaged', open: true });
    expect(s.context.resumeTo).toBe('fixing');
    expect(watchState(moveWatch(s, { type: 'signed_in' }))).toBe('fixing');
  });

  test('a triage held on the owner while an earlier fix is open goes back to fixing, and one that ended meanwhile does not', () => {
    const held = moveWatch(at('hit', RELEASED), { type: 'signin_lost', server: 'logs', detail: '' });
    expect(moveWatch(held, { type: 'triaged', open: true }).context.resumeTo).toBe('fixing');
    expect(moveWatch(held, { type: 'triaged', open: false }).context.resumeTo).toBe('watching');
    const heldFix = moveWatch(at('fixing', RELEASED), { type: 'signin_lost', server: 'logs', detail: '' });
    expect(heldFix.can({ type: 'fix_over', open: true })).toBe(false); // another fix is open: it is still fixing after
    expect(moveWatch(heldFix, { type: 'fix_over', open: false }).context.resumeTo).toBe('watching');
  });

  test('a snapshot saved as state and context comes back the same', () => {
    const s = run([{ type: 'mapped' }, { type: 'validated', confirm: false }, { type: 'released', at: T0 }]);
    const kept = JSON.parse(JSON.stringify({ state: watchState(s), context: s.context })) as {
      state: WatchState;
      context: WatchContext;
    };
    const back = restoreWatch(kept.state, kept.context);
    expect([watchState(back), back.context]).toEqual(['watching', s.context]);
    expect(watchState(moveWatch(back, { type: 'hit' }))).toBe('hit');
  });
});
