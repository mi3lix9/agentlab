// What a conversation can be asked to do is one table, read the same by the hub (to offer an action) and the companion
// (to refuse it with the same reason): every kind of conversation and every state has its row here.
import { expect, test } from 'bun:test';
import { capabilities, why } from '#backend/src/features/conversations/index.ts';

const head = { ch: 'D1', ts: '1.1', md: '📋 Sara' };

test('a case with a copy thread can be copied again; an errand, a vacation reply and an own task cannot, saying why', () => {
  expect(capabilities({ status: 'done', case: { copy: head } }).copyAgain).toEqual({ ok: true });
  const errand = capabilities({ status: 'done', case: { copy: null } }).copyAgain;
  expect(errand.ok).toBe(false);
  expect(why(errand)).toContain('answered in the sender’s own thread');
  const own = capabilities({ status: 'working', case: null }).copyAgain;
  expect(own).toEqual({ ok: false, reason: 'Only a case has a copy in your DM.' });
  // a copy that was never given a head text (an older case) has nothing to copy again either
  expect(capabilities({ status: 'done', case: { copy: { md: undefined } } }).copyAgain.ok).toBe(false);
});

test('a task can be stopped while it works, waits or is paused, and not once it ended', () => {
  for (const status of ['working', 'waiting', 'paused']) {
    expect(capabilities({ status, case: null }).stop).toEqual({ ok: true });
  }
  for (const status of ['done', 'stopped', 'failed']) {
    expect(capabilities({ status, case: null }).stop).toEqual({ ok: false, reason: 'That task is not running.' });
  }
});

test('why reads a verdict as its reason, or nothing when it is allowed', () => {
  expect(why({ ok: true })).toBe('');
  expect(why({ ok: false, reason: 'No.' })).toBe('No.');
});
