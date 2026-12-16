// The notice policy, pure: where each kind of notice to the owner goes, and which rules apply to a piece of work. The
// hub runs the same code.
import { describe, expect, test } from 'bun:test';
import {
  decide,
  first,
  KINDS,
  matches,
  prefs,
  rule,
  type Match,
  type Rule,
  type WorkEvent,
} from '#packages/core/src/policy.ts';

const APPS = ['slack', 'telegram', 'whatsapp'];
const BOTH = ['slack', 'telegram'];

function work(origin = 'slack', more: Partial<WorkEvent> = {}): WorkEvent {
  return { origin, work: 'task', by: 'owner', access: true, project: '', text: '', ...more };
}

function made(
  n: number,
  match: Record<string, unknown>,
  action: Record<string, unknown>,
  enabled = true,
  note = '',
): Rule {
  const [r, why] = rule({ id: n.toString(16), position: n, enabled, match, action, note }, APPS);
  if (!r) throw new Error(why.join('; '));
  return r;
}

function where(
  kind: (typeof KINDS)[number],
  origin: string,
  wanted: Record<string, string> = {},
  home = 'slack',
  reachable: string[] = BOTH,
  rules: Rule[] = [],
) {
  return decide(kind, work(origin), rules, prefs(wanted, APPS), home, reachable);
}

describe('policy', () => {
  test('with no config every kind goes where the work started', () => {
    for (const kind of KINDS) {
      for (const origin of ['slack', 'telegram'])
        expect(where(kind, origin)).toEqual({ to: 'origin', why: `kind ${kind}` });
    }
  });

  test.each([
    ['home', 'telegram', 'slack'],
    ['home', 'slack', 'origin'],
    ['telegram', 'slack', 'telegram'],
    ['telegram', 'telegram', 'origin'],
    ['origin', 'telegram', 'origin'],
  ])('a kind goes where its preference says (%s from %s)', (wanted, origin, to) => {
    expect(where('approval', origin, { approval: wanted }).to).toBe(to);
    expect(where('question', origin, { approval: wanted }).to).toBe('origin');
  });

  test.each([
    [['slack'], 'slack', 'origin'],
    [['slack', 'whatsapp'], 'whatsapp', 'whatsapp'],
    [['slack'], 'whatsapp', 'origin'],
  ])('a destination that cannot be reached falls back to home, then the origin', (reachable, home, to) => {
    const d = where('approval', 'slack', { approval: 'telegram' }, home, reachable);
    expect(d).toEqual({ to, why: 'fallback: telegram is not reachable' });
  });

  test('the origin is never a fallback reason', () => {
    expect(where('approval', 'telegram', {}, 'slack', []).to).toBe('origin');
  });

  test('work from the hub has home as its origin', () => {
    expect(where('finished', '').to).toBe('origin');
    expect(where('finished', '', { finished: 'telegram' }).to).toBe('telegram');
    expect(where('finished', '', { finished: 'slack' }, 'slack').to).toBe('origin');
  });

  test("a matching rule beats the kind's preference and the first match wins", () => {
    const rules = [
      made(2, {}, { do: 'notify', to: 'slack' }),
      made(1, { came_in_on: 'telegram' }, { do: 'notify', to: 'whatsapp' }),
      made(0, { came_in_on: 'telegram' }, { do: 'notify', to: 'slack' }, false),
    ];
    const got = where('approval', 'telegram', { approval: 'home' }, 'slack', APPS, rules);
    expect(got).toEqual({ to: 'whatsapp', why: 'rule 2' });
    expect(where('approval', 'whatsapp', {}, 'slack', APPS, rules).to).toBe('slack');
    const named = [made(0, {}, { do: 'notify', to: 'telegram' }, true, 'Everything on Telegram')];
    expect(where('review', 'slack', {}, 'slack', BOTH, named).why).toBe('rule "Everything on Telegram"');
  });

  test('first match is per kind of action', () => {
    const rules = [made(0, {}, { do: 'notify', to: 'home' }), made(1, {}, { do: 'instructions', text: 'Be brief.' })];
    expect(first(work(), rules, 'instructions')).toEqual(rules[1] ?? null);
    expect(first(work(), rules, 'approval')).toBeNull();
  });

  const parts: [Match, Partial<WorkEvent> & { origin?: string }, Partial<WorkEvent> & { origin?: string }][] = [
    [{ came_in_on: 'telegram' }, { origin: 'telegram' }, { origin: 'slack' }],
    [{ work: ['review', 'post'] }, { work: 'post' }, { work: 'task' }],
    [{ by: 'owner' }, { by: 'owner' }, { by: 'person', access: true }],
    [{ by: 'person' }, { by: 'person', access: false }, { by: 'owner' }],
    [{ by: 'access' }, { by: 'person', access: true }, { by: 'person', access: false }],
    [{ project: '/workspace/app' }, { project: '/workspace/app/mobile' }, { project: '/workspace/web' }],
    [{ words: ['Mobile', 'ios'] }, { text: 'the iOS build' }, { text: 'the web build' }],
    [{ came_in_on: 'slack', work: ['task'] }, {}, { work: 'review' }],
  ];
  test.each(parts)('each match part %j', (match, yes, no) => {
    expect(matches(work(yes.origin, yes), match)).toBe(true);
    expect(matches(work(no.origin, no), match)).toBe(false);
  });

  test.each([
    [{ match: { came_in_on: 'signal' }, action: { do: 'approval' } }, 'it came in on an app it does not run'],
    [{ match: {}, action: { do: 'shout' } }, 'then must be one of notify, instructions, approval, post'],
    [{ match: {}, action: { do: 'post', channel: ' ' } }, 'a post needs a channel'],
    [{ match: { words: ['  '] }, action: { do: 'approval' } }, 'words needs at least one word'],
    [{ match: {}, action: { do: 'notify', to: 'signal' } }, 'notices go home or to an app it runs'],
    [
      { match: {}, action: { do: 'instructions', text: 'x'.repeat(4001) } },
      'the instructions are longer than 4000 characters',
    ],
    [{ match: { colour: 'red' }, action: { do: 'approval' } }, "unknown match part 'colour'"],
    [{ match: {}, action: { do: 'approval' }, id: 'not hex' }, 'its id is not hex'],
  ])('a rule is refused with why: %s', (raw, why) => {
    expect(rule({ id: 'a1', position: 0, ...raw }, APPS)).toEqual([null, [why]]);
  });

  test("prefs fill in defaults and drop what they don't know", () => {
    const got = prefs({ approval: 'telegram', review: 'home', digest: 'slack', failed: 'signal' }, [
      'slack',
      'telegram',
    ]);
    expect(got).toEqual({
      approval: 'telegram',
      question: 'origin',
      finished: 'origin',
      failed: 'origin',
      review: 'home',
    });
    expect(prefs({ approval: 'telegram' }, ['slack']).approval).toBe('origin');
  });

  test('decide never picks an app outside reachable and the origin', () => {
    let seed = 7;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    function pick<T>(xs: readonly T[]): T {
      return xs[Math.floor(rnd() * xs.length)] as T;
    }
    const dests = ['origin', 'home', ...APPS, 'signal'];
    for (let i = 0; i < 2000; i++) {
      const origin = pick(['', ...APPS]);
      const home = pick(APPS);
      const reachable = APPS.filter(() => rnd() < 0.5);
      const wanted: Record<string, string> = {};
      for (const k of KINDS) if (rnd() < 0.7) wanted[k] = pick(dests);
      const rules = Array.from({ length: Math.floor(rnd() * 3) }, (_, n) =>
        made(n, { came_in_on: pick(APPS) }, { do: 'notify', to: pick(['home', ...APPS]) }),
      );
      const to = decide(pick(KINDS), work(origin), rules, prefs(wanted, APPS), home, reachable).to;
      expect(to === 'origin' || (reachable.includes(to) && to !== (origin || home))).toBe(true);
    }
  });
});
