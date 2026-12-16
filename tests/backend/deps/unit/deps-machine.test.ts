// The dependency run's machine (every state and its way out), the attribution of a red test run, and how a failed
// check's log is cut to why.
import { describe, expect, test } from 'bun:test';
import { attribute } from '#backend/src/features/deps/utils/attribute.ts';
import { problems, whyFailed } from '#backend/src/features/deps/utils/logs.ts';
import {
  begin,
  MAX_ALONE,
  move,
  restore,
  save,
  stateOf,
  type Failure,
  type RunEvent,
  type RunSnapshot,
  type Verdict,
} from '#backend/src/features/deps/machine.ts';
import type { Candidate } from '#backend/src/features/deps/utils/upgrade.ts';

const npm = (name: string): Candidate => ({ kind: 'npm', name, from: '1.0.0', to: '2.0.0' });
const run = (events: RunEvent[], from: RunSnapshot = begin(0)): RunSnapshot =>
  events.reduce((s, e) => move(s, e), from);
const found = (candidates: Candidate[]): RunEvent => ({ type: 'found', release: 'r1', candidates });
const checked = (v: Partial<Verdict> = {}): RunEvent => ({
  type: 'checked',
  verdict: { upgrade: [], log: '', flakes: [], baseRed: [], ...v },
});
const green = checked();
const upgradeAtFault = checked({ upgrade: ['tests (apps/host)'], log: 'tests failed twice' });
const flaky = checked({ flakes: [{ job: 'tests (apps/hub)', kind: 'flaky', log: 'red' }] });
const failed = (check: string): RunEvent => ({ type: 'check_failed', check, log: 'x' });

describe('the run machine', () => {
  test('together and green: the release and its base found, checked here, taken', () => {
    const states: string[] = [];
    let s = begin(5);
    for (const e of [found([npm('a'), npm('b')]), green, { type: 'accepted' }] as RunEvent[]) {
      s = move(s, e);
      states.push(stateOf(s));
    }
    expect(states).toEqual(['checking', 'accepting', 'done']);
    expect(s.context).toMatchObject({ startedAt: 5, release: 'r1' });
    expect(s.context.passed.map((c) => c.name)).toEqual(['a', 'b']);
  });

  test('nothing newer: done at once, its release kept; the release out of reach: failed, saying why', () => {
    expect(stateOf(run([found([])]))).toBe('done');
    expect(run([found([])]).context.release).toBe('r1');
    const out = run([{ type: 'unreachable', reason: 'ENOENT' }]);
    expect([stateOf(out), out.context.error]).toEqual(['failed', 'could not start from the release: ENOENT']);
  });

  test('red on the upgrade twice and green without it: one upgrade alone is held, nothing taken', () => {
    const s = run([found([npm('a')]), upgradeAtFault]);
    expect(stateOf(s)).toBe('done');
    expect(s.context.held).toEqual([{ candidate: npm('a'), check: 'test', log: 'tests failed twice' }]);
    expect(s.context.passed).toEqual([]);
  });

  test('a flake or the base’s own failure is not the upgrade’s: taken, the flake kept, the base’s red test remembered', () => {
    const taken = run([found([npm('a')]), flaky]);
    expect(stateOf(taken)).toBe('accepting');
    expect(taken.context.passed).toEqual([npm('a')]);
    expect(taken.context.flakes.map((f) => [f.job, f.kind])).toEqual([['tests (apps/hub)', 'flaky']]);
    const onBase = run([
      found([npm('a')]),
      checked({ flakes: [{ job: 'scripts', kind: 'base', log: '' }], baseRed: ['scripts'] }),
    ]);
    expect(stateOf(onBase)).toBe('accepting');
    expect(onBase.context.baseRed).toEqual(['scripts']);
  });

  test('a set of many held is bisected: each alone on what passed, capped, the rest deferred', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f'].map(npm);
    let s = run([found(six), upgradeAtFault]);
    expect(stateOf(s)).toBe('checking');
    expect([s.context.phase, s.context.alone?.name, s.context.tries]).toEqual(['alone', 'a', 1]);
    s = run([upgradeAtFault], s); // a is the upgrade's
    expect(s.context.held.map((h) => h.candidate.name)).toEqual(['a']);
    s = run([green], s); // b passes
    expect(s.context.trying.map((c) => c.name)).toEqual(['b', 'c']);
    s = run([flaky], s); // c is red, but a flake: taken
    expect(s.context.passed.map((c) => c.name)).toEqual(['b', 'c']);
    s = run([failed('typecheck')], s); // d fails the typecheck
    expect(stateOf(s)).toBe('accepting');
    expect(s.context.tries).toBe(MAX_ALONE);
    expect(s.context.held.map((h) => [h.candidate.name, h.check])).toEqual([
      ['a', 'test'],
      ['d', 'typecheck'],
    ]);
    expect(s.context.deferred.map((c) => c.name)).toEqual(['e', 'f']);
    expect(s.context.flakes.map((f) => f.job)).toEqual(['tests (apps/hub)']);
  });

  test('a failed check: a set of many is bisected, one upgrade alone is held', () => {
    expect(stateOf(run([found([npm('a'), npm('b')]), failed('install')]))).toBe('checking');
    const one = run([found([npm('a')]), failed('install')]);
    expect([stateOf(one), one.context.held[0]?.check]).toEqual(['done', 'install']);
  });

  test('past the run’s deadline, what passed is taken and the rest deferred', () => {
    const deadline: RunEvent = { type: 'deadline', reason: 'the run reached its 8 h' };
    const passedOne = run([found([npm('a'), npm('b'), npm('c')]), upgradeAtFault, green]); // a passed alone
    const late = run([deadline], passedOne);
    expect(stateOf(late)).toBe('accepting');
    expect(late.context.passed).toEqual([npm('a')]);
    expect(late.context.deferred.map((c) => c.name)).toEqual(['b', 'c']);
    expect(late.context.notes).toEqual(['the run reached its 8 h']);
    expect(run([deadline], run([found([npm('a')])])).context.deferred).toEqual([npm('a')]);
  });

  test('a move the machine does not list throws; a saved run comes back where it was; an older job’s starts over', () => {
    expect(() => move(begin(0), { type: 'accepted' })).toThrow('a dependency run in finding cannot take accepted');
    const checking = run([found([npm('a'), npm('b')]), upgradeAtFault]);
    const resumed = restore(JSON.parse(JSON.stringify(save(checking))) as ReturnType<typeof save>);
    expect([stateOf(resumed), resumed.context.alone?.name]).toEqual(['checking', 'a']);
    expect(stateOf(move(resumed, green))).toBe('checking');
    expect(() => restore({ state: 'bisecting', context: checking.context })).toThrow('no state it can rest in');
    // a run saved while it waited for CI on GitHub
    const older = { state: 'awaiting_ci', context: { main: 'm1' } } as unknown as ReturnType<typeof save>;
    expect(() => restore(older)).toThrow('no state it can rest in');
    const olderChecking = { state: 'checking', context: { main: 'm1' } } as unknown as ReturnType<typeof save>;
    expect(() => restore(olderChecking)).toThrow('from an older job');
  });
});

describe('attribution', () => {
  const job = (name: string, ok: boolean) => ({ name, ok });
  const first: Failure = {
    log: 'tests (apps/hub):\n(fail) the hub > lists',
    jobs: [job('tests (apps/hub)', false)],
  };
  const decided = (ok: boolean | null, log = 'tests (apps/hub):\n(fail) again'): Failure => ({
    log: ok === false ? log : '',
    jobs: ok === null ? [] : [job('tests (apps/hub)', ok)],
  });

  test('red on the candidate again and green on the base: the upgrade’s, with the rerun as its proof', () => {
    expect(attribute(first, decided(false), decided(true))).toEqual({
      upgrade: ['tests (apps/hub)'],
      log: 'tests (apps/hub) failed with the upgrade twice and passed without it.\ntests (apps/hub):\n(fail) again',
      flakes: [],
      baseRed: [],
    });
  });

  test('red on the base too: it fails on this machine without the upgrade, never the upgrade’s', () => {
    const v = attribute(first, decided(false), decided(false));
    expect(v.upgrade).toEqual([]);
    expect(v.flakes.map((f) => [f.job, f.kind])).toEqual([['tests (apps/hub)', 'base']]);
    expect(v.baseRed).toEqual(['tests (apps/hub)']);
  });

  test('green when run again: a flake', () => {
    const v = attribute(first, decided(true), decided(true));
    expect(v.upgrade).toEqual([]);
    expect(v.flakes.map((f) => [f.job, f.kind])).toEqual([['tests (apps/hub)', 'flaky']]);
    // green again on the candidate though red on the base: still the base's
    expect(attribute(first, decided(true), decided(false)).flakes[0]?.kind).toBe('base');
  });

  test('a rerun or control that never ran the test cannot clear the upgrade', () => {
    const noBase = { log: 'the base could not be installed: offline', jobs: [] };
    const held = attribute(first, decided(false), noBase);
    expect(held.upgrade).toEqual(['tests (apps/hub)']);
    // it says the base never ran, never that the test passed without the upgrade
    expect(held.log).toStartWith(
      'tests (apps/hub) failed with the upgrade twice; without it they could not be run (the base could not be installed: offline).',
    );
    expect(held.log).not.toContain('passed without it');
    expect(attribute(first, decided(null), decided(true)).upgrade).toEqual(['tests (apps/hub)']);
  });
});

describe('logs', () => {
  test('a log says why: failed tests, lint findings with where, type errors; else its last lines', () => {
    expect(whyFailed('one\ntwo\n')).toBe('one\ntwo');
    const lint = [
      '$ oxlint --type-aware',
      '  x typescript-eslint(no-meaningless-void-operator): void operator is useless here',
      '   ,-[apps/x.test.ts:12:5]',
      '11 |   foo();',
      "apps/y.ts(3,7): error TS2322: Type 'a' is not assignable",
      '(pass) fine',
      '(fail) the hub > lists',
    ].join('\n');
    const why = whyFailed(lint);
    expect(why).toContain('x typescript-eslint(no-meaningless-void-operator): void operator is useless here');
    expect(why).toContain(',-[apps/x.test.ts:12:5]');
    expect(why).toContain('(fail) the hub > lists');
    expect(why).not.toContain('11 |');
    expect(why).not.toContain('(pass) fine');
    expect(problems(why)).toEqual([
      'apps/x.test.ts:12 void operator is useless here (no-meaningless-void-operator)',
      "apps/y.ts:3 Type 'a' is not assignable (TS2322)",
    ]);
  });
});
