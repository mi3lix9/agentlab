import { describe, expect, it } from 'vitest';
import type { RoutingTry, Where } from '@agentlab/core/hub-companions';
import {
  ANY,
  actionOf,
  channelLabel,
  destChoices,
  exampleOf,
  missing,
  moved,
  reason,
  templates,
  verdict,
  withMatch,
  wordsLabel,
  wordsOf,
  workLabel,
  type RuleDraft,
} from '@/features/routing-rules/utils/routing';

const where = (over: Partial<Where> = {}): Where => ({ to: 'slack', origin: true, why: 'kind approval', ...over });
const tried = (first: Partial<RoutingTry['first']>, w: Where = where()): RoutingTry => ({
  ...w,
  notices: { approval: w, question: w, finished: w, failed: w, review: w },
  first: { notify: null, instructions: null, approval: null, post: null, ...first },
});
const rule = (over: Partial<RuleDraft> = {}): RuleDraft => ({
  id: 'b2',
  match: {},
  action: { do: 'notify', to: 'telegram' },
  note: '',
  enabled: true,
  ...over,
});
const saved = [
  { id: 'a1', note: 'Reviews from Slack' },
  { id: 'b2', note: '' },
];

describe('rule tokens', () => {
  it('sets one match part, and leaves it out at any or empty', () => {
    expect(withMatch({ by: 'owner' }, 'by', 'person')).toEqual({ by: 'person' });
    expect(withMatch({ by: 'owner', work: ['task'] }, 'by', ANY)).toEqual({ work: ['task'] });
    expect(withMatch({ work: ['task'] }, 'work', [])).toEqual({});
    expect(withMatch({ project: '/workspace/a' }, 'project', '')).toEqual({});
    expect(withMatch({}, 'words', wordsOf(' invoice, , bill '))).toEqual({ words: ['invoice', 'bill'] });
  });

  it('reads the parts left at any as such', () => {
    expect(workLabel(undefined)).toBe('anything');
    expect(workLabel(['review', 'task'])).toBe('a task or a review');
    expect(wordsLabel([])).toBe('about anything');
    expect(wordsLabel(['invoice', 'bill'])).toBe('mentioning “invoice” or “bill”');
  });

  it('starts a new kind of action with what it needs, and says what is missing', () => {
    const notify = { do: 'notify', to: 'telegram' } as const;
    expect(actionOf('notify', notify)).toBe(notify);
    expect(actionOf('post', notify, 'C1')).toEqual({ do: 'post', channel: 'C1' });
    expect(actionOf('instructions', notify)).toEqual({ do: 'instructions', text: '' });
    expect(missing({ do: 'instructions', text: ' ' })).toBe('Write its instructions');
    expect(missing({ do: 'post', channel: '' })).toBe('Pick a channel');
    expect(missing({ do: 'approval' })).toBeNull();
  });

  it('offers where the work started for a kind, not for a rule', () => {
    const r = { apps: ['slack', 'telegram'] as const, home: 'slack' as const };
    expect(destChoices({ ...r, apps: [...r.apps] }).map((c) => c.value)).toEqual([
      'origin',
      'home',
      'slack',
      'telegram',
    ]);
    expect(destChoices({ ...r, apps: [...r.apps] }, true).map((c) => c.label)).toEqual([
      'home (Slack)',
      'Slack',
      'Telegram',
    ]);
  });

  it('finds the one rule a drag moved and how far', () => {
    // a swap of neighbours reads either way; this is the one now first
    expect(moved(['a', 'b', 'c'], ['b', 'a', 'c'])).toEqual({ id: 'b', by: -1 });
    expect(moved(['a', 'b', 'c'], ['c', 'a', 'b'])).toEqual({ id: 'c', by: -2 });
    expect(moved(['a', 'b', 'c'], ['b', 'c', 'a'])).toEqual({ id: 'a', by: 2 });
    expect(moved(['a', 'b'], ['a', 'b'])).toBeNull();
  });

  it('tries a rule on work it matches: someone else by default, at home when it could come from anywhere', () => {
    expect(exampleOf({}, 'slack')).toMatchObject({
      origin: 'slack',
      work: 'task',
      by: 'person',
      access: false,
      text: '',
    });
    expect(
      exampleOf({ by: 'access', came_in_on: 'telegram', work: ['review'], words: ['a', 'b'] }, 'slack'),
    ).toMatchObject({
      origin: 'telegram',
      work: 'review',
      by: 'person',
      access: true,
      text: 'a b',
    });
    expect(exampleOf({ by: 'owner' }, 'slack')).toMatchObject({ by: 'owner' });
  });

  it('names why a notice goes where it goes', () => {
    expect(reason(where(), null, saved, 'approval')).toBe('your Approvals setting');
    expect(reason(where({ why: 'rule "Reviews from Slack"' }), 'a1', saved, 'review')).toBe(
      'rule “Reviews from Slack”',
    );
    expect(reason(where({ why: 'rule 2' }), 'b2', saved, 'review')).toBe('rule 2');
    expect(reason(where({ why: 'rule "x"' }), '', saved, 'review')).toBe('this rule');
    expect(reason(where({ why: 'fallback: telegram is not reachable' }), null, saved, 'failed')).toBe(
      'Telegram can’t be reached right now',
    );
  });

  it('says what a rule does right now, and when another rule comes first', () => {
    const toTelegram = where({ to: 'telegram', origin: false, why: 'rule 2' });
    expect(verdict(rule(), tried({ notify: 'b2' }, toTelegram), saved, (id) => id)).toEqual({
      tone: 'ok',
      text: 'Right now its notices go to Telegram.',
    });
    expect(verdict(rule(), tried({ notify: 'a1' }), saved, (id) => id)).toEqual({
      tone: 'warn',
      text: 'Rule “Reviews from Slack” comes first, so this one never applies. Move it higher.',
    });
    const fallback = where({ why: 'fallback: telegram is not reachable' });
    expect(verdict(rule(), tried({ notify: 'b2' }, fallback), saved, (id) => id).text).toBe(
      'Telegram can’t be reached right now, so its notices go to where it started (Slack).',
    );
    expect(
      verdict(rule({ id: undefined, action: { do: 'approval' } }), tried({ approval: '' }), saved, (id) => id).text,
    ).toBe('Every post waits for your yes.');
    expect(
      verdict(rule({ action: { do: 'post', channel: 'C1' } }), tried({ post: 'b2' }), saved, () => '#general').text,
    ).toBe('Its result is offered to #general; you preview it first.');
    expect(verdict(rule({ enabled: false }), tried({}), saved, (id) => id).tone).toBe('idle');
  });

  it('suggests rules that fit its apps and channels', () => {
    const one = templates({ apps: ['slack'], home: 'slack' }, []);
    expect(one.map((t) => t.title)).toEqual([
      'Approve what others ask for',
      'Others’ work comes home',
      'Urgent comes home',
    ]);
    const two = templates({ apps: ['slack', 'telegram'], home: 'slack' }, [
      { id: 'C1', name: 'reviews', member: true, app: 'slack' },
      { id: 'C2', name: 'random', member: false, app: 'slack' },
    ]);
    expect(two.map((t) => t.title)).toEqual([
      'Approve what others ask for',
      'Others’ work in Telegram',
      'Reviews to #reviews',
      'Urgent comes home',
    ]);
    expect(two[2]?.rule.action).toEqual({ do: 'post', channel: 'C1' });
    expect(channelLabel([{ id: 'C1', name: 'reviews', member: true, app: 'slack' }], 'C1')).toBe('#reviews');
    expect(channelLabel([], 'C9')).toBe('C9');
  });
});
