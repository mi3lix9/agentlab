import { describe, expect, test } from 'bun:test';
import { HALT_CHECKS, HALT_TRIES } from '@agentlab/core/docket-model';
import {
  freshMention,
  MENTION_STATES,
  mentionMachine,
  mentionState,
  moveMention,
  reportOf,
  restoreMention,
  type MentionEvent,
} from '#backend/src/features/mentions/machine.ts';

function run(events: MentionEvent[]) {
  return events.reduce(moveMention, freshMention());
}

const CHAT: MentionEvent = { type: 'chat', thread: 't1', atMs: 100_000 };

describe('the mention run machine', () => {
  test('it knows every state it keeps', () => {
    expect(new Set(Object.keys(mentionMachine.config.states ?? {}))).toEqual(new Set(MENTION_STATES));
  });

  test('a chat, its reply, posted: answered', () => {
    const started = run([CHAT]);
    expect([mentionState(started), started.context.thread, started.context.startedMs]).toEqual([
      'started',
      't1',
      100_000,
    ]);
    expect(reportOf(started)).toEqual({ state: 'started' });
    const replied = moveMention(started, { type: 'replied', reply: 'hi' });
    expect([mentionState(replied), replied.context.reply, reportOf(replied)]).toEqual(['replied', 'hi', null]);
    const answered = moveMention(replied, { type: 'posted' });
    expect([mentionState(answered), answered.status, reportOf(answered)]).toEqual([
      'answered',
      'done',
      { state: 'answered' },
    ]);
  });

  test('a silent chat is reminded once, then fails; a reply after the reminder still counts', () => {
    expect(mentionState(run([CHAT, { type: 'ended_silent' }]))).toBe('reminded');
    const failed = run([CHAT, { type: 'ended_silent' }, { type: 'ended_silent' }]);
    expect(reportOf(failed)).toEqual({ state: 'failed', reason: 'the chat ended without an answer' });
    expect(mentionState(run([CHAT, { type: 'ended_silent' }, { type: 'replied', reply: 'late' }]))).toBe('replied');
  });

  test('an overdue or cancelled chat is stopped: stopping, confirming, then failed once T3 shows it settled', () => {
    for (const before of [[CHAT], [CHAT, { type: 'ended_silent' }]] as MentionEvent[][]) {
      expect(mentionState(run([...before, { type: 'overdue' }]))).toBe('stopping');
      expect(mentionState(run([...before, { type: 'cancel', by: 'owner' }]))).toBe('stopping');
    }
    const sent = run([CHAT, { type: 'overdue' }, { type: 'interrupt_sent', why: 'T3 took the stop' }]);
    expect([mentionState(sent), sent.context.halts, reportOf(sent)]).toEqual(['confirming', 1, null]);
    expect(sent.can({ type: 'interrupt_sent', why: '' })).toBe(false); // a sent stop is not a stopped chat
    const failed = moveMention(sent, { type: 'chat_settled', why: "T3 shows the chat's run settled" });
    expect(reportOf(failed)).toEqual({ state: 'failed', reason: 'it took over an hour' });
    const cancelled = run([CHAT, { type: 'cancel', by: 'owner' }, { type: 'chat_settled', why: 'ended' }]);
    expect(reportOf(cancelled)).toEqual({ state: 'failed', reason: 'cancelled by owner' });
    expect(reportOf(run([{ type: 'cancel', by: 'owner' }]))).toEqual({ state: 'failed', reason: 'cancelled by owner' });
  });

  test('HALT_TRIES stops refused, or whose chat T3 still shows running, leave it stuck with what was seen', () => {
    const refused = Array.from({ length: HALT_TRIES }, (): MentionEvent => ({
      type: 'interrupt_failed',
      why: 'T3 is down',
    }));
    const stuck = run([CHAT, { type: 'overdue' }, ...refused]);
    expect([mentionState(stuck), stuck.status, stuck.context.halts]).toEqual(['stuck', 'done', HALT_TRIES]);
    expect(reportOf(stuck)).toEqual({
      state: 'failed',
      reason: 'it took over an hour, and its T3 chat is still running (T3 is down): stop it in T3',
    });
    const reads = Array.from({ length: HALT_CHECKS }, (): MentionEvent => ({ type: 'still_running', why: 'running' }));
    const round: MentionEvent[] = [{ type: 'interrupt_sent', why: '' }, ...reads];
    expect(mentionState(run([CHAT, { type: 'overdue' }, ...round]))).toBe('stopping');
    const ignored = run([CHAT, { type: 'overdue' }, ...Array.from({ length: HALT_TRIES }, () => round).flat()]);
    expect([mentionState(ignored), ignored.context.haltWhy]).toEqual(['stuck', 'running']);
  });

  test('a row saved overdue comes back stopping', () => {
    const old = restoreMention('overdue', { thread: 't1', startedMs: 1000, reply: '', why: '' });
    expect([mentionState(old), old.context.why, old.context.halts]).toEqual(['stopping', 'it took over an hour', 0]);
  });

  test('no chat, or a reply Docket refused, fails with why', () => {
    expect(reportOf(run([{ type: 'fail', why: 'no T3' }]))).toEqual({ state: 'failed', reason: 'no T3' });
    const refused = run([CHAT, { type: 'replied', reply: 'x' }, { type: 'fail', why: 'archived' }]);
    expect(reportOf(refused)).toEqual({ state: 'failed', reason: 'archived' });
  });

  test('a move its state does not take throws; an over run takes nothing', () => {
    expect(() => moveMention(freshMention(), { type: 'posted' })).toThrow(
      'a mention run dispatched cannot take posted',
    );
    expect(() => run([CHAT, { type: 'fail', why: 'x' }])).toThrow('cannot take fail');
    expect(() => run([CHAT, { type: 'overdue' }, { type: 'replied', reply: 'x' }])).toThrow('cannot take replied');
    const events: MentionEvent[] = [
      CHAT,
      { type: 'ended_silent' },
      { type: 'replied', reply: 'x' },
      { type: 'overdue' },
      { type: 'cancel', by: 'x' },
      { type: 'interrupt_sent', why: 'x' },
      { type: 'interrupt_failed', why: 'x' },
      { type: 'chat_settled', why: 'x' },
      { type: 'still_running', why: 'x' },
      { type: 'posted' },
      { type: 'fail', why: 'x' },
    ];
    for (const over of ['answered', 'failed', 'stuck'] as const) {
      const snap = restoreMention(over, { thread: 't1', startedMs: 1000, reply: '', why: '' });
      expect(events.some((e) => snap.can(e))).toBe(false);
    }
  });
});
