import { describe, expect, test } from 'bun:test';
import {
  FIX_STATES,
  fixMachine,
  fixOver,
  fixState,
  freshFix,
  moveFix,
  restoreFix,
  type FixEvent,
  type FixState,
} from '#backend/src/features/watches/fix.machine.ts';

const PR = { repo: 'acme/api', number: 131, url: 'https://github.com/acme/api/pull/131' };

const EVENTS: FixEvent[] = [
  { type: 'verdict', verdict: 'ours', summary: 'the retry loop drops the idempotency key' },
  { type: 'covered', by: 'w1/broke/a', summary: 'the same retry bug' },
  { type: 'pr_opened', pr: PR, sha: 'f00d' },
  { type: 'adopted', pr: PR, sha: 'c0de', by: 'yosef-gh', title: 'fix: guard the retry' },
  { type: 'adopted_merged', pr: PR, sha: 'c0de', by: 'yosef-gh', title: 'fix: guard the retry', mergedBy: 'sara-gh' },
  { type: 'moved', sha: 'feed' },
  { type: 'reviewed', verdict: 'approve', url: 'https://github.com/acme/api/pull/131#review', sha: 'beef' },
  { type: 'review_skipped', why: 'no companion with a GitHub App' },
  { type: 'offered' },
  { type: 'merge', by: 'the owner', approval: 'signed' },
  { type: 'undo' },
  { type: 'run' },
  { type: 'merged' },
  { type: 'released', at: 1_800_000_000 },
  { type: 'confirmed' },
  { type: 'merge_failed', why: 'CI is failing' },
  { type: 'decline', by: 'the owner' },
  { type: 'failed', why: 'the chat ended without a PR' },
  { type: 'stopped', why: 'the watch was stopped' },
];

// a stopped watch dismisses every fix GitHub isn't merging yet
const STOP = { stopped: 'dismissed' } as const;

// the watch's own fix: what a colleague's adopted PR may also take (moved, merged or closed while it is reviewed,
// released, confirmed) is refused here
const MATRIX: [FixState, Partial<Record<FixEvent['type'], FixState>>][] = [
  ['triage', { verdict: 'drafting', covered: 'dismissed', failed: 'failed', ...STOP }],
  ['drafting', { pr_opened: 'pr_open', adopted: 'pr_open', adopted_merged: 'merged', failed: 'failed', ...STOP }],
  ['pr_open', { reviewed: 'reviewed', review_skipped: 'reviewed', failed: 'failed', ...STOP }],
  ['reviewed', { offered: 'waiting_owner', ...STOP }],
  ['waiting_owner', { merge: 'merging', decline: 'declined', merged: 'merged', ...STOP }],
  ['changes_asked', { decline: 'declined', merged: 'merged', moved: 'pr_open', ...STOP }],
  ['merging', { run: 'merge_running', merge_failed: 'waiting_owner', undo: 'waiting_owner', ...STOP }],
  ['merge_running', { merged: 'merged', merge_failed: 'waiting_owner' }], // no undo, no stop: GitHub is merging it
  ['merged', {}],
  ['released', { confirmed: 'confirmed' }],
  ['confirmed', {}],
  ['dismissed', {}],
  ['declined', {}],
  ['failed', {}],
];

// a colleague's adopted PR differs from the own fix's matrix only where it says so
const ADOPTED: [FixState, Partial<Record<FixEvent['type'], FixState>>][] = [
  [
    'pr_open',
    { reviewed: 'reviewed', review_skipped: 'reviewed', moved: 'pr_open', merged: 'merged', decline: 'declined' },
  ],
  ['waiting_owner', { merge: 'merging', decline: 'declined', merged: 'merged', moved: 'pr_open' }],
  ['merged', { released: 'released' }],
];

const at = (state: FixState, adopted = false) =>
  restoreFix(state, { ...freshFix().context, adopted: adopted ? { by: 'yosef-gh', title: 'fix: guard' } : null });

describe('the fix machine', () => {
  test('it knows every state it keeps, and the matrix tries each', () => {
    expect(new Set(Object.keys(fixMachine.config.states ?? {}))).toEqual(new Set(FIX_STATES));
    expect(new Set(MATRIX.map(([s]) => s))).toEqual(new Set(FIX_STATES));
  });

  for (const [state, allowed] of MATRIX) {
    test(`${state}: takes only its events, each to its state`, () => {
      for (const event of EVENTS) {
        const target = allowed[event.type];
        if (target) expect([event.type, fixState(moveFix(at(state), event))]).toEqual([event.type, target]);
        else expect(() => moveFix(at(state), event)).toThrow(`a fix ${state} cannot take ${event.type}`);
      }
    });
  }

  for (const [state, allowed] of ADOPTED) {
    test(`${state}, a colleague’s PR adopted: also takes ${Object.keys(allowed).join(', ')}`, () => {
      for (const event of EVENTS) {
        const target = allowed[event.type] ?? MATRIX.find(([s]) => s === state)?.[1][event.type];
        if (target) expect([event.type, fixState(moveFix(at(state, true), event))]).toEqual([event.type, target]);
        else expect(() => moveFix(at(state, true), event)).toThrow(`a fix ${state} cannot take ${event.type}`);
      }
    });
  }

  test('a colleague’s PR: adopted, reviewed, merged on GitHub, in production, then confirmed', () => {
    const adopted = EVENTS.filter((e) =>
      ['verdict', 'adopted', 'reviewed', 'offered', 'merged', 'released'].includes(e.type),
    )
      .filter((e) => e.type !== 'verdict' || e.verdict === 'ours')
      .reduce(moveFix, freshFix());
    expect([fixState(adopted), adopted.context.adopted, adopted.context.sha, adopted.context.releasedAt]).toEqual([
      'released',
      { by: 'yosef-gh', title: 'fix: guard the retry' },
      'beef',
      1_800_000_000,
    ]);
    expect(fixState(moveFix(adopted, { type: 'confirmed' }))).toBe('confirmed');
  });

  test('a PR already merged when it is adopted skips the review and the offer, and goes on to production', () => {
    const merged = [
      { type: 'verdict', verdict: 'ours', summary: 'x' },
      EVENTS.find((e) => e.type === 'adopted_merged'),
    ].reduce((s, e) => moveFix(s, e as FixEvent), freshFix());
    expect([fixState(merged), merged.context.adopted, merged.context.sha, merged.context.by]).toEqual([
      'merged',
      { by: 'yosef-gh', title: 'fix: guard the retry' },
      'c0de',
      'sara-gh',
    ]);
    const released = moveFix(merged, { type: 'released', at: 1_800_000_000 });
    expect(fixState(moveFix(released, { type: 'confirmed' }))).toBe('confirmed');
  });

  test('a changes verdict on an adopted PR is not offered for Merge; a moved head clears the review', () => {
    const reviewed = [
      { type: 'verdict', verdict: 'ours', summary: 'x' },
      EVENTS.find((e) => e.type === 'adopted'),
      { type: 'reviewed', verdict: 'changes', url: '', sha: 'beef', findings: 'the null case is still thrown' },
      { type: 'offered' },
    ] as FixEvent[];
    const asked = reviewed.reduce(moveFix, freshFix());
    expect([fixState(asked), asked.context.findings]).toEqual(['changes_asked', 'the null case is still thrown']);
    const moved = moveFix(asked, { type: 'moved', sha: 'feed' });
    expect([fixState(moved), moved.context.sha, moved.context.review, moved.context.findings]).toEqual([
      'pr_open',
      'feed',
      '',
      '',
    ]);
  });

  test('ours: drafted, opened, reviewed, offered, merged by the owner', () => {
    const merged = EVENTS.filter((e) =>
      ['verdict', 'pr_opened', 'reviewed', 'offered', 'merge', 'run', 'merged'].includes(e.type),
    ).reduce(moveFix, freshFix());
    expect([
      fixState(merged),
      merged.context.pr,
      merged.context.review,
      merged.context.by,
      merged.context.sha, // the commit the review saw, not the one the PR was opened with
      fixOver('merged'),
    ]).toEqual(['merged', PR, 'approve', 'the owner', 'beef', true]);
  });

  test('noise or not ours ends it dismissed; a refused merge goes back to the owner with why', () => {
    const noise = moveFix(freshFix(), { type: 'verdict', verdict: 'noise', summary: 'deploy chatter' });
    expect([fixState(noise), noise.context.verdict]).toEqual(['dismissed', 'noise']);
    expect(fixState(moveFix(freshFix(), { type: 'verdict', verdict: 'not_ours', summary: '' }))).toBe('dismissed');
    const covered = moveFix(freshFix(), { type: 'covered', by: 'w1/broke/a', summary: 'the same retry bug' });
    expect([fixState(covered), covered.context.verdict, covered.context.coveredBy]).toEqual([
      'dismissed',
      'ours',
      'w1/broke/a',
    ]);
    const back = moveFix(at('merge_running'), { type: 'merge_failed', why: 'CI is failing' });
    expect([fixState(back), back.context.why]).toEqual(['waiting_owner', 'CI is failing']);
  });
});
