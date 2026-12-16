import { bot, fresh, got, IDLE_RECORD, setSettings, slack, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { epochMs, stamp } from '@agentlab/t3/db';
import { outbox } from '#backend/src/features/outbox/index.ts';
import * as nudge from '#backend/src/features/tasks/utils/nudge.ts';
import { resumeTurn, type TurnData } from '#backend/src/features/tasks/utils/turn-data.ts';
import { RESTART_CUT_MS } from '@agentlab/t3/ended';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { useSlack } from '#backend/src/features/channels/index.ts';
import { asks } from '#backend/src/features/companions/index.ts';
import { AGENT_DOWN_LIMIT_MS, COMP, RESUME_GRACE_MS } from '#tests/backend/support/companion/env.ts';
import * as errands from '#backend/src/features/cases/utils/errands.ts';
import * as mirror from '#backend/src/features/cases/utils/mirror.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import {
  key,
  ledger,
  machine,
  state,
  tasking as tasks,
  type Json,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { aTask, agentSends, snapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack); // errands' Slack-only parts (the harness should set this; see helpers-tasks.ts)
});
afterEach(() => {
  mock.restore();
});

const ERRAND_CASE: Task['case'] = {
  head: 'errand',
  mode: 'private',
  copy: null,
  private: { ch: 'D_OWNER', ts: '9.1' },
};

function snap(status: string | null, answer: string | null = null, extra: Partial<t3.Snapshot> = {}): void {
  spyOn(t3, 'snapshot').mockImplementation(snapshot(status, answer, extra));
}

function kinds(t: Task, ...fields: string[]): unknown[][] {
  return ledger.items(t).map((i) => fields.map((f) => (i as Json)[f]));
}

// The agent answers the chat through its outbox: the one way its words reach a thread.
function answers(t: Task, text = 'The queue is empty.'): Promise<string> {
  return agentSends(t, [{ type: 'message', to: 'thread', text }]);
}

// When T3 asked for the run a message started: a moment after that message went in, as it does in life.
function after(sentAt: string): string {
  return stamp(epochMs(sentAt) + 5);
}

// The follow-up the companion sent into the chat (its first message to T3 since `sent` began recording).
function followUps(): string[] {
  const sent: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  });
  return sent;
}

test('a finished turn that answered through the outbox ends answered, and the line points at it', async () => {
  t3Quiet();
  const t = aTask();
  await answers(t);
  snap('completed', 'The queue is empty.');
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('answered');
  expect(t.phase).toBe('answered');
  expect(bot.text()).toContain('queue is empty');
  expect(bot.text()).toContain('answered ↓');
  expect(kinds(t, 'kind', 'to', 'state')).toEqual([['message', 'thread', 'sent']]);
});

test('what the agent wrote last is never posted: a turn that sent nothing is asked once', async () => {
  t3Quiet();
  const sent = followUps();
  snap('completed', 'The queue is empty.');
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true); // its follow-up's run is the turn's end now
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain('You sent nothing to');
  expect(sent[0]).toContain('send it now through the outbox');
  expect(sent[0]).toContain('end the turn');
  expect(machine.nudgedAt(t)).not.toBe('');
  expect(bot.text()).not.toContain('queue is empty');
});

test('the follow-up goes once: its run has yet to start, then it ends silent, and nothing is asked twice', async () => {
  t3Quiet();
  const sent = followUps();
  snap('completed', 'The queue is empty.');
  const t = aTask();
  await tasks.tick(t);
  await tasks.tick(t); // T3 has not started the run it asked for yet: the turn goes on
  expect(machine.running(t)).toBe(true);
  snap('completed', 'Nothing to add.', { requested: after(machine.nudgedAt(t)) }); // the follow-up's run began and ended
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('silent');
  expect(t.phase).toBe('answered');
  expect(sent).toHaveLength(1);
  expect(bot.text()).not.toContain('queue is empty');
  expect(bot.text()).not.toContain('Nothing to add');
  expect(bot.text()).toContain('done'); // the line closes
  expect(kinds(t, 'kind', 'state')).toEqual([['final', 'silent']]);
});

test('an answer sent after the follow-up is posted, and the turn ends answered', async () => {
  t3Quiet();
  const sent = followUps();
  snap('completed', 'The queue is empty.');
  const t = aTask();
  await tasks.tick(t);
  await answers(t, '3 of 41 runs failed.');
  snap('completed', 'Sent.', { requested: after(machine.nudgedAt(t)) });
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('answered');
  expect(bot.text()).toContain('3 of 41 runs failed.');
  expect(sent).toHaveLength(1);
});

test('a turn that says it has nothing to do or say is never asked', async () => {
  t3Quiet();
  const sent = followUps();
  const t = aTask();
  await agentSends(t, [{ type: 'no_action', why: 'it was only a thanks' }]);
  snap('completed', 'You are welcome.');
  await tasks.tick(t);
  expect(sent).toEqual([]);
  expect(machine.outcome(t)).toBe('silent');
  expect(bot.text()).not.toContain('welcome');
});

test('a message to a channel or an approval counts as sent; a refused item (a bad edit, a poll that is not there) does not', async () => {
  t3Quiet();
  const sent = followUps();
  const nothing = aTask({ extra: { thread: 'T_A', thread_ts: '1.1' } });
  await agentSends(nothing, [
    { type: 'message', to: [], text: 'hi' },
    { type: 'edit', id: '99', text: 'the complete new text' },
    { type: 'poll_change', poll: '9', text: 'new intro' },
    { type: 'bogus' },
  ]);
  expect(ledger.items(nothing).map((i) => i.state)).toEqual(['refused', 'refused', 'refused', 'refused']);
  expect(ledger.handedOver(nothing)).toBe(false);
  snap('completed', 'Done.');
  await tasks.tick(nothing);
  expect(sent).toHaveLength(1); // nothing went: asked
  const counted: [string, unknown][] = [
    ['2.1', { type: 'message', to: '#random', text: 'for the channel' }],
    ['3.1', { type: 'approval', action: 'delete the old bucket', details: 'x' }],
  ];
  for (const [ts, item] of counted) {
    const t = aTask({ extra: { thread: `T_${ts}`, thread_ts: ts } });
    await agentSends(t, [item]);
    expect(ledger.handedOver(t)).toBe(true);
    await tasks.tick(t);
    expect(machine.running(t)).toBe(false);
  }
  expect(sent).toHaveLength(1); // no follow-up for either: they were handed over
});

test('an approval counts as sent; the turn that follows its decision is held to the same rules', async () => {
  t3Quiet();
  const sent = followUps();
  const t = aTask();
  await agentSends(t, [{ type: 'approval', action: 'delete the old bucket', details: 'x' }]);
  snap('completed', 'Waiting for your OK.');
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(sent).toEqual([]); // the approval was the hand-over
  await Bun.sleep(2);
  await tasks.followUp(t, 'APPROVED: delete the old bucket', null, '9.9', 'thread');
  expect(machine.running(t)).toBe(true);
  expect(ledger.handedOver(t)).toBe(false); // the approval belongs to the turn before
  const n = sent.length;
  snap('completed', 'Deleted it.');
  await tasks.tick(t);
  expect(sent).toHaveLength(n + 1);
  expect(sent.at(-1)).toContain('You sent nothing to');
  expect(bot.text()).not.toContain('Deleted it.');
});

test('a btw that takes the running turn over is a new thing to answer: an answer sent before it does not stand for it', async () => {
  t3Quiet();
  const sent = followUps();
  const t = aTask();
  await answers(t, 'The first answer.');
  expect(ledger.handedOver(t)).toBe(true);
  await Bun.sleep(2);
  machine.retakeTurn(t, 'owner', 'thread'); // the person writes again while the turn runs
  expect(ledger.handedOver(t)).toBe(false);
  snap('completed', 'Done.');
  await tasks.tick(t);
  expect(sent).toHaveLength(1); // its answer is missing: asked
  await answers(t, 'The second answer.');
  expect(ledger.handedOver(t)).toBe(true);
});

test("a btw after the follow-up gets its own: the turn's follow-up is for the message it answers", () => {
  t3Quiet();
  const t = aTask();
  machine.nudged(t, stamp());
  expect(machine.nudgedAt(t)).not.toBe('');
  machine.retakeTurn(t, 'owner', 'thread');
  expect(machine.nudgedAt(t)).toBe('');
});

test("a turn ending in a question box answered by message posts the box's question with its options, and waits", async () => {
  t3Quiet();
  const sent = followUps();
  const item = { questions: [{ question: 'Which one?', options: [{ label: 'Staging' }, { label: 'Prod' }] }] };
  snap('completed', 'Could you send a link to the new feedback?', { asked: [item] });
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('asked');
  expect(t.phase).toBe('waiting_answer');
  expect(t.question).toBeTruthy();
  expect(sent).toEqual([]); // a question is never asked for an answer
  expect(bot.text()).toContain('Which one?');
  expect(bot.text()).toContain('Staging');
  expect(bot.text()).toContain('Prod');
  expect(t.options).toEqual({ '1': 'Staging', '2': 'Prod' });
  expect(bot.text()).not.toContain('send a link'); // never the agent's last words
});

test('a question box already posted when it was asked is not posted again when the turn ends', async () => {
  t3Quiet();
  const item = { questions: [{ question: 'Which one?', options: [{ label: 'Staging' }, { label: 'Prod' }] }] };
  snap('', null, { running: true, requests: [['r1', 'user_input', item]] });
  const t = aTask();
  await tasks.tick(t);
  const posted = bot.messages.length;
  snap('completed', 'x', { asked: [item] });
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('asked');
  expect(bot.messages).toHaveLength(posted);
});

test('a question box the agent opens is posted from its request, with the options a reply can pick', async () => {
  t3Quiet();
  const item = { questions: [{ question: 'Which one?', options: [{ label: 'Staging' }, { label: 'Prod' }] }] };
  snap('', null, { running: true, requests: [['r1', 'user_input', item]] });
  const t = aTask();
  await tasks.tick(t);
  expect(t.options).toEqual({ '1': 'Staging', '2': 'Prod' });
  expect(bot.text()).toContain('Which one?');
  expect(bot.text()).toContain('Staging');
});

test('workers still running hold the turn: no follow-up until they settle', async () => {
  t3Quiet();
  const sent = followUps();
  snap('completed', 'Waiting on the lanes.', { workers: [['T_LANE', 'lane', true]] });
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(sent).toEqual([]);
});

test('a failed, stopped, cut, limited or restarting run is never asked for an answer', async () => {
  t3Quiet();
  const sent = followUps();
  for (const [status, extra] of [
    ['failed', { error: 'boom' }],
    ['cancelled', { last_done: stamp(Date.now() - tasks.CANCEL_GRACE_MS - SECOND_MS) }],
    [
      'interrupted',
      {
        last_done: ago(RESTART_CUT_MS + 5 * SECOND_MS),
        interrupted_at: ago(RESTART_CUT_MS + 5 * SECOND_MS),
        interrupted_cut: 'owner',
      },
    ],
  ] as const) {
    snap(status, 'text', extra);
    const t = aTask({ extra: { thread: `T_${status}`, thread_ts: status } });
    await tasks.tick(t);
    expect(sent).toEqual([]);
    expect(['failed', 'stopped']).toContain(machine.outcome(t));
  }
  snap('completed', 'text', { limit: [true, Date.now() + 60_000] });
  await tasks.tick(aTask({ extra: { thread: 'T_L', thread_ts: 'limit' } }));
  expect(sent).toEqual([]);
});

test('a follow-up T3 refuses is not retried: the turn ends as it stands, saying so where only the owner reads', async () => {
  t3Quiet();
  spyOn(t3, 'send').mockResolvedValue({ ok: false, error: 'T3 is down' });
  snap('completed', 'Done.');
  const t = aTask({ extra: { channel: 'D_OWNER' } });
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('silent');
  expect(machine.nudgedAt(t)).toBe(''); // never sent: nothing waits for a run
  expect(bot.text()).toContain('Finished without a reply. Open the chat in T3 to see why.');
  expect(bot.text()).not.toContain('Done.');
});

test('the follow-up is stamped before it is sent, so the run it starts is requested after the stamp', async () => {
  t3Quiet();
  let stampedWhenSent = '';
  const t = aTask();
  spyOn(t3, 'send').mockImplementation(() => {
    stampedWhenSent = machine.nudgedAt(t);
    return Promise.resolve({ ok: true });
  });
  snap('completed', 'Done.');
  await tasks.tick(t);
  expect(stampedWhenSent).not.toBe('');
  expect(machine.nudgedAt(t)).toBe(stampedWhenSent);
});

test('a turn that stays silent after its follow-up says so only where the owner alone reads', async () => {
  t3Quiet();
  followUps();
  for (const [channel, shown] of [
    ['D_OWNER', true], // the owner's own DM
    ['C9', false], // a channel thread others read
  ] as const) {
    bot.reset();
    const t = aTask({ extra: { channel, thread: `T_${channel}` } });
    snap('completed', 'The private brief says no.');
    await tasks.tick(t); // the follow-up
    snap('completed', 'The private brief says no.', { requested: after(machine.nudgedAt(t)) });
    await tasks.tick(t); // its run ended with nothing sent
    expect(machine.outcome(t)).toBe('silent');
    expect(bot.text().includes('Finished without a reply')).toBe(shown);
    expect(bot.text()).not.toContain('private brief');
  }
});

test('a turn that said it had nothing to say, or answered, gets no silent line', async () => {
  t3Quiet();
  followUps();
  const quiet = aTask({ extra: { channel: 'D_OWNER', thread: 'T_Q' } });
  await agentSends(quiet, [{ type: 'no_action', why: 'a thanks' }]);
  snap('completed', 'x');
  await tasks.tick(quiet);
  const answered = aTask({ extra: { channel: 'D8', thread: 'T_A', thread_ts: '8.1' } });
  await answers(answered, 'Here.');
  await tasks.tick(answered);
  expect(bot.text()).not.toContain('Finished without a reply');
});

test("the follow-up names whose answer is waited for: a colleague's turn, a decision (both), a group's author", async () => {
  t3Quiet();
  const nudged = async (t: Task): Promise<string> => {
    const sent = followUps();
    snap('completed', 'x');
    await tasks.tick(t);
    return sent[0] ?? '';
  };
  const CASE: Task['case'] = {
    head: 'own',
    mode: 'private',
    copy: { ch: 'D_OWNER', ts: '61.0' },
    private: { ch: 'D_OWNER', ts: '61.1' },
  };
  const colleague = aTask({
    kind: 'colleague',
    who: 'U_ALEX',
    case: CASE,
    extra: { thread: 'T_C', thread_ts: '60.1' },
  });
  expect(await nudged(colleague)).toMatch(/You sent nothing to (Alex|U_ALEX) this turn/); // known by name or not
  const decision = aTask({ kind: 'colleague', who: 'U_ALEX', case: CASE, extra: { thread: 'T_D', thread_ts: '60.2' } });
  if (decision.turn) decision.turn = { ...decision.turn, by: 'decision' };
  const told = await nudged(decision);
  expect(told).toMatch(/You sent nothing to (Alex|U_ALEX) and \S+ this turn/); // the colleague, and the owner too
  // a group chat where another member wrote: that member, not the first colleague of the task
  const group = aTask({ kind: 'colleague', who: 'U_ALEX', extra: { thread: 'T_G', thread_ts: '60.3' } });
  machine.retakeTurn(group, 'colleague', 'thread', 'U_BEA'); // Bea writes in the group while Alex's turn runs
  expect(machine.turn(group).who).toBe('U_BEA');
  const author = await nudged(group);
  expect(author).toMatch(/You sent nothing to (Bea|U_BEA) this turn/);
  expect(author).not.toMatch(/Alex|U_ALEX/);
  // the owner writes in the colleague's thread: the colleague reads the answer there, so the colleague is named
  const inTheirThread = aTask({
    kind: 'colleague',
    who: 'U_ALEX',
    case: CASE,
    extra: { thread: 'T_T', thread_ts: '60.4' },
  });
  if (inTheirThread.turn) inTheirThread.turn = { ...inTheirThread.turn, by: 'owner', place: 'thread' };
  const ownerWrote = await nudged(inTheirThread);
  expect(ownerWrote).toMatch(/You sent nothing to (Alex|U_ALEX) this turn/);
  expect(ownerWrote).not.toMatch(/nothing to \S+ and \S+ this turn/); // the colleague alone
});

test('an item that went nowhere never counts as handed over: failed, withdrawn, a failed upload', () => {
  const t = aTask();
  ledger.add(t, 'message', 'failed', { to: 'thread', text: 'x' });
  ledger.add(t, 'approval', 'withdrawn', { text: 'a change the agent took back' });
  const upload = ledger.add(t, 'message', 'sent', {
    to: 'thread',
    text: 'with a file',
    attachments: [{ name: 'a.png', path: '', state: 'failed', note: 'the app did not take it' }],
  });
  expect(upload.state).toBe('sent');
  expect(ledger.handedOver(t)).toBe(false);
  ledger.add(t, 'message', null, { to: 'thread', text: 'still on its way' }); // received: on its way
  expect(ledger.handedOver(t)).toBe(true);
  const waiting = aTask({ extra: { thread: 'T_W', thread_ts: '9.2' } });
  ledger.add(waiting, 'message', 'awaiting_owner', { to: 'Ali', text: 'a draft the owner will see' });
  expect(ledger.handedOver(waiting)).toBe(true); // waiting for the owner's approval counts
});

test('a message whose upload failed gets the follow-up: nothing reached the chat', async () => {
  t3Quiet();
  const sent = followUps();
  const t = aTask({ extra: { channel: 'C9', thread: 'T_U', thread_ts: '9.3', outbox: 'C9-93' } });
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  writeFileSync(join(outbox.outboxFolder(), t.outbox, 'proof.png'), 'png');
  spyOn(bot, 'filesUploadV2').mockRejectedValue(new Error('upload broke'));
  await agentSends(t, [{ type: 'message', to: 'thread', text: 'Proof', files: ['proof.png'] }]);
  expect(ledger.items(t).at(-1)?.attachments?.[0]?.state).toBe('failed');
  snap('completed', 'Done.');
  await tasks.tick(t);
  expect(sent.at(-1)).toContain('You sent nothing to');
});

test('a follow-up refused after the turn was stopped meanwhile does not raise', async () => {
  t3Quiet();
  const t = aTask();
  spyOn(t3, 'send').mockImplementation(() => {
    machine.endTurn(t, 'stopped', true); // the owner's stop lands while the message is in flight
    return Promise.resolve({ ok: false, error: 'T3 is down' });
  });
  expect(await nudge.send(t)).toBe(false);
  expect(machine.running(t)).toBe(false);
});

test('a tick whose follow-up is refused after the turn was stopped meanwhile leaves the ended turn alone', async () => {
  t3Quiet();
  const t = aTask();
  spyOn(t3, 'send').mockImplementation(() => {
    machine.endTurn(t, 'stopped', true); // the owner's stop lands while the follow-up is in flight
    return Promise.resolve({ ok: false, error: 'T3 is down' });
  });
  snap('completed', 'Done.');
  await tasks.tick(t); // must not finish a turn that already ended
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('stopped');
  expect(bot.text()).not.toContain('Finished without a reply');
});

test('an errand that stays silent after its follow-up tells the owner in the errand thread, never the requester', async () => {
  t3Quiet();
  followUps();
  const t = aTask({ who: 'U_ALEX', kind: 'errand', case: ERRAND_CASE, extra: { channel: 'D_OWNER' } });
  snap('completed', 'The private brief says no.');
  await tasks.tick(t); // the follow-up
  snap('completed', 'The private brief says no.', { requested: after(machine.nudgedAt(t)) });
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('silent');
  const told = bot.messages.filter((m) => String(m['text']).includes('Finished without a reply'));
  expect(told.map((m) => m['channel'])).toEqual(['D_OWNER']);
  expect(bot.text()).not.toContain('private brief');
});

test("a message only to the owner does not answer a colleague's turn, nor one only to the colleague the owner's", async () => {
  t3Quiet();
  const CASE: Task['case'] = {
    head: 'own',
    mode: 'private',
    copy: { ch: 'D_OWNER', ts: '61.0' },
    private: { ch: 'D_OWNER', ts: '61.1' },
  };
  const colleagueTurn = aTask({
    kind: 'colleague',
    who: 'U_ALEX',
    case: CASE,
    extra: { thread: 'T_C', thread_ts: '60.1' },
  });
  await agentSends(colleagueTurn, [{ type: 'message', to: 'owner', text: 'For you only.' }]);
  expect(ledger.handedOver(colleagueTurn)).toBe(true); // anyone
  expect(ledger.handedOver(colleagueTurn, machine.audience(colleagueTurn))).toBe(false); // Alex waits
  await agentSends(colleagueTurn, [{ type: 'message', to: 'colleague', text: 'For Alex.' }]);
  expect(ledger.handedOver(colleagueTurn, machine.audience(colleagueTurn))).toBe(true);
  const ownerTurn = aTask({
    kind: 'colleague',
    who: 'U_ALEX',
    case: CASE,
    extra: { thread: 'T_O', thread_ts: '60.2' },
  });
  if (ownerTurn.turn) ownerTurn.turn = { ...ownerTurn.turn, by: 'owner', place: 'case' };
  await agentSends(ownerTurn, [{ type: 'message', to: 'colleague', text: 'For Alex.' }]);
  expect(ledger.handedOver(ownerTurn, machine.audience(ownerTurn))).toBe(false); // the owner wrote privately
  await agentSends(ownerTurn, [{ type: 'message', to: 'owner', text: 'Done.' }]);
  expect(ledger.handedOver(ownerTurn, machine.audience(ownerTurn))).toBe(true);
  // a side answer is the companion's, never the agent's hand-over
  const side = aTask({ extra: { thread: 'T_S', thread_ts: '70.1' } });
  ledger.add(side, 'message', 'sent', { to: 'owner', text: 'Right now: ...', side: true });
  expect(ledger.handedOver(side)).toBe(false);
});

test('an escalation whose default run never starts is treated as any turn after the grace: asked once', async () => {
  t3Quiet();
  const sent = followUps();
  spyOn(t3, 'escalate').mockResolvedValue({ ok: true });
  const t = aTask({ extra: { model: 'standard' } });
  await agentSends(t, [{ type: 'escalate', why: 'needs a code change' }]);
  expect(t.escalated).toBeTruthy();
  const handed = sent.length;
  snap('completed', 'Handing this on.');
  await tasks.tick(t);
  expect(sent).toHaveLength(handed); // within the grace: the turn goes on
  t.escalated = stamp(Date.now() - tasks.ESCALATE_GRACE_MS - SECOND_MS); // the run never began
  await tasks.tick(t);
  expect(t.escalated).toBeUndefined();
  expect(sent).toHaveLength(handed + 1);
  expect(sent.at(-1)).toContain('You sent nothing to');
});

test('a busy model gets an automatic continue', async () => {
  t3Quiet();
  snap('failed', null, { error: '{"message": "Selected model is at capacity"}' });
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(t.retry?.state).toBe('waiting');
  expect(t.retry?.count).toBe(1);
});

test('with auto retry off the failure is reported', async () => {
  t3Quiet();
  setSettings({ auto_retry: false });
  snap('failed', null, { error: '{"message": "Selected model is at capacity"}' });
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('failed');
  expect(t.phase).toBe('failed');
});

test('an errand that needs nothing closes quietly', async () => {
  t3Quiet();
  snap('completed', 'Only Sam can decide this.');
  const t = aTask({ who: 'U_ALEX', kind: 'errand', case: ERRAND_CASE, extra: { channel: 'D_OWNER' } });
  await agentSends(t, [{ type: 'no_action', why: 'only Sam can decide this' }]);
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('nothing_to_do');
  expect(t.phase).toBe('nothing_to_do');
  expect(t.closed).toContain('Nothing to do');
  expect(bot.messages).toEqual([]);
  const last = ledger.items(t).at(-1);
  expect([last?.state, last?.text]).toEqual(['silent', 'only Sam can decide this']);
});

// An errand whose agent handed over `items` and whose turn ended; -> [task, what the errand saw of its turn's end, in order].
async function errandTurn(items: unknown[]): Promise<[Task, unknown[][]]> {
  snap('completed', 'Done.');
  const seen: unknown[][] = [];
  const closeHead = errands.closeHead;
  const afterTurn = errands.afterTurn;
  spyOn(errands, 'closeHead').mockImplementation(async (t, phase, status) => {
    seen.push(['head', status?.ended ?? phase, machine.running(t)]);
    await closeHead(t, phase, status);
  });
  spyOn(errands, 'afterTurn').mockImplementation(async (t, completed) => {
    seen.push(['after_turn', completed, machine.running(t)]);
    await afterTurn(t, completed);
  });
  const t = aTask({ who: 'U_ALEX', kind: 'errand', case: ERRAND_CASE, extra: { channel: 'D_OWNER' } });
  await agentSends(t, items);
  await tasks.tick(t);
  return [t, seen];
}

test('an errand needing nothing closes its head then sends what waited while its turn still runs', async () => {
  t3Quiet();
  const [t, seen] = await errandTurn([{ type: 'no_action', why: 'only Sam can decide this' }]);
  expect(seen).toEqual([
    ['head', 'nothing', true],
    ['after_turn', true, true],
  ]);
  expect(machine.outcome(t)).toBe('nothing_to_do');
  expect(t.closed).toContain('Nothing to do');
});

test('any other errand turn leaves the head and sends what waited', async () => {
  t3Quiet();
  const [t, seen] = await errandTurn([{ type: 'message', to: 'thread', text: 'Done: Alex has access now.' }]);
  expect(seen).toEqual([['after_turn', true, true]]);
  expect(machine.outcome(t)).toBe('answered');
});

test("a failure at the turn's end stops it there", async () => {
  t3Quiet();
  snap('completed', 'Done.');
  spyOn(errands, 'afterTurn').mockRejectedValue(new Error('division by zero'));
  const t = aTask({ who: 'U_ALEX', kind: 'errand', extra: { channel: 'D_OWNER' } });
  await agentSends(t, [{ type: 'no_action', why: 'nothing to do' }]);
  expect(tasks.tick(t)).rejects.toThrow('division by zero');
  await Bun.sleep(0);
  expect(machine.running(t)).toBe(true);
});

test('NO_REPLY and NO_ACTION lines mean nothing now', async () => {
  t3Quiet();
  const sent = followUps();
  snap('completed', 'NO_REPLY: nothing new');
  const t = aTask();
  await tasks.tick(t);
  expect(sent).toHaveLength(1); // asked like any turn that sent nothing
  expect(bot.text()).not.toContain('NO_REPLY');
});

test.each([
  ['status?', true],
  ["how's it going", true],
  ['any update?', true],
  ["what's going on?", true],
  ['where is it at', true],
  ['updates?', true],
  ['update', true],
  ['any news?', true],
  ['push the updates', false],
  ['fix the status badge', false],
  ['check the status page and update the docs please now', false],
])('status questions are told apart from instructions: %p', (message, isStatus) => {
  expect(tasks.isStatusAsk(message)).toBe(isStatus);
});

test('a child cut off by a restart holds the turn until T3 resumes it', async () => {
  // the lead ended its turn waiting on QA; a restart interrupted QA's run: nothing is over yet
  t3Quiet();
  const before = new Date(Date.now() - 5000).toISOString();
  snap('completed', 'Waiting on the QA child thread.', {
    last_done: before,
    interrupted_at: stamp(),
    interrupted_cut: 'restart',
  });
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(bot.text()).not.toContain('Waiting on the QA');
});

test('a helper cut well before the lead ran and ended again does not hold the turn', async () => {
  // a usage limit cut a helper, the lead started it again and finished 132 s later: nothing is left for T3 to resume
  t3Quiet();
  const cut = new Date(Date.now() - 132_000).toISOString();
  snap('completed', 'The review is published.', {
    last_done: stamp(),
    interrupted_at: cut,
    interrupted_cut: 'restart',
  });
  const t = aTask();
  await answers(t, 'The review is published.');
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('answered');
});

test('a helper cut just before the lead ended still holds the turn for T3 to resume it', async () => {
  // a restart cut QA and the lead's carried-on turn ended at once, before T3 got to QA
  t3Quiet();
  const sent = followUps();
  const cut = new Date(Date.now() - 30_000).toISOString();
  snap('completed', 'Waiting on the QA child thread.', {
    last_done: stamp(),
    interrupted_at: cut,
    interrupted_cut: 'restart',
  });
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(sent).toEqual([]); // the work is not over: no follow-up yet
});

test('a cut off run that T3 never resumes ends the turn after the grace', async () => {
  t3Quiet();
  snap('completed', 'Waiting on the QA child thread.', {
    interrupted_at: '2026-01-01T00:00:00Z',
    interrupted_cut: 'restart',
  });
  const t = aTask();
  await answers(t, 'The QA lane did not finish.');
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
});

test('nothing is concluded while the agent is down', async () => {
  t3Quiet();
  const sent = followUps();
  snap('completed', 'Done.');
  spyOn(t3, 'agentUp').mockResolvedValue(false);
  const t = aTask();
  await answers(t, 'Done.');
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(t.down_since).toBeTruthy();
  t.down_since = (t.down_since ?? 0) - (AGENT_DOWN_LIMIT_MS + SECOND_MS); // down for too long: decide as before
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('answered');
  expect(sent).toEqual([]);
});

test('history lists what was done with the person lately', () => {
  setSettings({ github_people: [{ github: 'alex-gh', slack: 'U_ALEX' }] });
  const now = epochMs(stamp());
  const review = { id: 'example/app#57', title: 'group trees', author: 'Alex-GH', asked_by: [] };
  aTask({ running: false, extra: { channel: 'C1', thread_ts: '1.1', thread: 'T_R', review } });
  aTask({
    running: false,
    who: 'U_ALEX',
    kind: 'colleague',
    extra: { channel: 'C1', thread_ts: '2.1', thread: 'T_G', title: 'Fix the export' },
  });
  aTask({
    running: false,
    who: 'U_ALI',
    kind: 'colleague',
    extra: { channel: 'C1', thread_ts: '3.1', thread: 'T_OTHER', title: 'Not Alex' },
  });
  aTask({
    running: false,
    who: 'U_ALEX',
    kind: 'colleague',
    extra: { channel: 'C1', thread_ts: '4.1', thread: 'T_OLD', start: '2026-01-01T00:00:00Z' },
  });
  aTask({
    who: 'U_ALEX',
    kind: 'colleague',
    extra: { channel: 'C1', thread_ts: '5.1', thread: 'T_NOW', title: 'Still going' },
  });
  const lines = tasks.historyWith('U_ALEX', now);
  expect(lines).toHaveLength(3);
  expect(lines[0]).toContain('Reviewed example/app#57 (group trees): answered · T3 chat T_R');
  expect(lines[1]).toContain('Task "Fix the export": answered · T3 chat T_G');
  expect(lines[2]).toContain('Task "Still going": in progress · T3 chat T_NOW');
});

test('a new message in a DM sees the last days and its history', async () => {
  t3Quiet();
  const calls: Json[] = [];
  const sent: string[] = [];
  spyOn(bot.conversations, 'history').mockImplementation((kw: Json) => {
    calls.push(kw);
    return Promise.resolve({ ok: true, messages: [{ ts: '80.1', user: 'U_ALEX', text: 'I fixed them' }] });
  });
  spyOn(t3, 'startThread').mockImplementation((_p, _t, message) => {
    sent.push(message);
    return Promise.resolve(['T_NEW', '']);
  });
  spyOn(tasks, 'historyWith').mockReturnValue(['- [9:58 AM] Reviewed example/app#57: posted']);
  await tasks.start('D_U_ALEX', '80.1', '80.1', 'I fixed them', null, 'U_ALEX');
  const first = calls[0] ?? {};
  expect(Number(first['latest']) - Number(first['oldest'])).toBe(3 * 86400);
  expect(first['limit']).toBe(20);
  expect(sent[0]).toContain('the 3 days before it');
  expect(sent[0]).toContain('Reviewed example/app#57');
});

for (const ask of ['status?', 'btw did you run the e2e tests?', '/btw which branch?']) {
  for (const busy of [true, false]) {
    test(`a side question is answered by the quick model and never reaches the chat: ${ask} busy=${busy}`, async () => {
      t3Quiet();
      const sent: string[] = [];
      const asked: string[] = [];
      spyOn(t3, 'send').mockImplementation((_tid, msg) => {
        sent.push(msg);
        return Promise.resolve({ ok: true });
      });
      spyOn(t3, 'digest').mockResolvedValue('Running: yes\n- reasoning: running the e2e tests');
      spyOn(t3, 'triage').mockImplementation((prompt) => {
        asked.push(prompt);
        return Promise.resolve({ ok: true, text: 'Running the e2e tests.', error: '' });
      });
      const t = aTask({ running: busy });
      const turn = { ...t.turn };
      await tasks.followUp(t, ask, null, '9.5', 'thread');
      expect(sent).toEqual([]);
      expect(asked[0]).toContain('running the e2e tests');
      expect((asked[0]?.split('Question: ')[1] ?? '').slice(0, 8)).not.toContain('btw');
      expect(bot.text()).toContain('Running the e2e tests.');
      expect(bot.text()).toContain("the agent wasn't interrupted");
      expect(t.turn).toEqual(turn); // a side answer is no turn
    });
  }
}

test('without the quick model a status ask gets the plain summary', async () => {
  t3Quiet();
  spyOn(t3, 'digest').mockResolvedValue('');
  spyOn(t3, 'triage').mockResolvedValue({ ok: false, text: '', error: 'down' });
  snap('completed', 'x', { running: true });
  spyOn(t3, 'record').mockResolvedValue({ ...IDLE_RECORD, last_answer: 'Half way through the migration.' });
  await tasks.followUp(aTask({ extra: { channel: 'D_OWNER' } }), 'status?', null, '9.6', 'thread'); // the owner's own DM
  expect(bot.text()).toContain('Half way through the migration');
  bot.reset();
  await tasks.followUp(aTask(), 'status?', null, '9.7', 'thread'); // a channel thread: others read it
  expect(bot.text()).toContain('Still working');
  expect(bot.text()).not.toContain('Half way through the migration');
});

for (const mode of ['private', 'shared'] as const) {
  test(`a colleague's status ask gets the record only in a shared case: ${mode}`, async () => {
    // private: the agent's work is for the owner, so the ask goes to the agent; shared: the thread is public anyway
    t3Quiet();
    spyOn(t3, 'digest').mockResolvedValue('r');
    spyOn(t3, 'triage').mockResolvedValue({ ok: true, text: 'Reviewing PR 6257.', error: '' });
    const t = aTask({
      who: 'U_ALEX',
      kind: 'colleague',
      case: { head: 'own', mode, copy: { ch: 'D_OWNER', ts: '61.0' }, private: { ch: 'D_OWNER', ts: '61.1' } },
      extra: { channel: 'D_U_ALEX', thread_ts: '60.1' },
    });
    mirror.begin(t);
    slack?.noticed(bot.say('D_U_ALEX', '60.1', '60.5', 'U_ALEX', 'any update?'));
    await tasks.followUp(t, 'any update?', null, '60.5', 'thread', 'U_ALEX');
    const inCopy = bot.messages.filter((m) => m['channel'] === 'D_OWNER' && m['thread_ts'] === '61.0');
    expect(JSON.stringify(inCopy)).toContain('any update?'); // copied into the case's copy
    const theirs = bot.messages.some(
      (m) => m['channel'] === 'D_U_ALEX' && JSON.stringify(m).includes('Reviewing PR 6257.'),
    );
    expect(theirs).toBe(mode === 'shared');
  });
}

for (const delivery of ['queued', 'started']) {
  test(`a follow-up that waits behind the running turn says so: ${delivery}`, async () => {
    t3Quiet();
    spyOn(t3, 'send').mockResolvedValue({ ok: true, delivery });
    spyOn(t3, 'digest').mockResolvedValue('r');
    spyOn(t3, 'triage').mockResolvedValue({ ok: true, text: 'Running the deep reviews.', error: '' });
    await tasks.followUp(aTask(), 'the table looks broken on mobile', null, '9.7', 'thread');
    const { settled } = await import('#backend/src/features/tasks/index.ts');
    await settled();
    const told = 'Queued: the agent reads this when its current step ends. Right now: Running the deep reviews.';
    expect(bot.text().includes(told)).toBe(delivery === 'queued');
  });
}

// The quick model's verdict on every ask; -> the prompts it was given.
function sizedAs(word: string): string[] {
  const asked: string[] = [];
  spyOn(t3, 'triage').mockImplementation((prompt) => {
    asked.push(prompt);
    return Promise.resolve({ ok: true, text: word, error: '' });
  });
  return asked;
}

// Every chat started: [prompt, tier]; a DM with nothing before the ask.
function starts(): [string, string][] {
  spyOn(bot.conversations, 'history').mockResolvedValue({ ok: true, messages: [] });
  const begun: [string, string][] = [];
  spyOn(t3, 'startThread').mockImplementation((_p, _t, message, _id, tier) => {
    begun.push([message, tier ?? 'default']);
    return Promise.resolve(['T_NEW', '']);
  });
  return begun;
}

function onlyTask(): Task {
  const all = Object.values(state.tasks);
  expect(all).toHaveLength(1);
  return got(all[0], 'task');
}

test('a question starts on the standard model and is answered there', async () => {
  t3Quiet();
  const asked = sizedAs('standard');
  const begun = starts();
  await tasks.start('D_OWNER', '70.1', '70.1', 'how many CI runs failed this week?');
  expect(begun).toHaveLength(1);
  const [prompt, tier] = begun[0] ?? ['', ''];
  expect(tier).toBe('leafy'); // the owner's tier for tasks, which Accounts resolves
  expect(asked).toEqual([]); // the quick model never decides to climb
  expect(prompt).toContain('## You are on the standard model');
  expect(prompt).toContain('"type": "escalate"');
  const t = onlyTask();
  expect(t.model).toBe('standard');
  await answers(t, '3 of 41.');
  snap('completed', '3 of 41.');
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('answered');
  expect(bot.text()).toContain('3 of 41.');
});

for (const verdict of [
  { ok: false, text: '', error: 'down' },
  { ok: true, text: 'maybe', error: '' },
]) {
  test(`an unsized ask starts on the standard model: ${verdict.text || verdict.error}`, async () => {
    t3Quiet();
    spyOn(t3, 'triage').mockResolvedValue(verdict);
    const begun = starts();
    await tasks.start('D_OWNER', '71.1', '71.1', 'hi');
    expect(begun.map(([, tier]) => tier)).toEqual(['leafy']);
  });
}

test('a big ask still starts on the standard model: nothing sizes it, and only that model can hand it on', async () => {
  t3Quiet();
  const asked = sizedAs('deep');
  const begun = starts();
  await tasks.start('D_OWNER', '72.1', '72.1', 'fix the flaky login test across the auth modules and open a PR');
  expect(begun).toHaveLength(1);
  const [prompt, tier] = begun[0] ?? ['', ''];
  expect(asked).toEqual([]);
  expect(tier).toBe('leafy');
  expect(prompt).toContain('"type": "escalate"');
  // nothing the agent writes at the end of a turn is posted: it answers through the outbox
  expect(prompt).toContain('Nothing you write at the end of a turn is posted. To answer, send it through the outbox.');
  expect(prompt).not.toContain('NO_REPLY');
  expect(prompt).not.toContain('NO_ACTION');
  expect(prompt).not.toContain('your final message');
  expect(onlyTask().model).toBe('standard');
});

test('a task too big for the standard model moves once to the default model in the same chat', async () => {
  t3Quiet();
  const switched: string[] = [];
  const sent: [string, string][] = [];
  spyOn(t3, 'escalate').mockImplementation((tid) => {
    switched.push(tid);
    return Promise.resolve({ ok: true });
  });
  spyOn(t3, 'send').mockImplementation((tid, msg) => {
    sent.push([tid, msg]);
    return Promise.resolve({ ok: true });
  });
  const t = aTask({ extra: { model: 'standard' } });
  await agentSends(t, [{ type: 'escalate', why: 'needs a code change' }]);
  expect(switched).toEqual(['T1']);
  expect(t.model).toBe('default');
  expect(sent).toHaveLength(1);
  expect(sent[0]?.[0]).toBe('T1');
  expect(sent[0]?.[1]).toContain('needs a code change'); // the same chat: it has the whole conversation
  snap('completed', 'Handing this on.');
  await tasks.tick(t); // the standard run is over, the default model's has yet to start: the turn goes on, never asked
  expect(machine.running(t)).toBe(true);
  expect(sent).toHaveLength(1); // only the hand-over itself
  expect(bot.text()).not.toContain('Handing this on');
  await Bun.sleep(10); // the default model's run is requested a moment after the hand-over, and answers after that
  await answers(t, 'Fixed it: PR #12.');
  snap('completed', 'Fixed it: PR #12.', { requested: after(t.escalated ?? '') }); // the default model's run began
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('answered');
  expect(bot.text()).toContain('Fixed it');
  expect(kinds(t, 'kind', 'text')).toEqual([['message', 'Fixed it: PR #12.']]); // one answer
  expect('escalated' in t).toBe(false);
  await agentSends(t, [{ type: 'escalate', why: 'again' }]); // already on the default model: nothing happens
  expect(switched).toEqual(['T1']);
  expect(sent).toHaveLength(1);
});

test('a run a T3 restart cancelled holds the turn until T3 carries on', async () => {
  t3Quiet();
  const t = aTask();
  snap('cancelled', null, { last_cut: 'restart' });
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(bot.text()).not.toContain('Stopped');
  await answers(t, 'Carried on and done.');
  snap('completed', 'Carried on and done.');
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('answered');
  expect(bot.text()).toContain('Carried on and done.');
});

test('a cancelled run nothing carries on ends the turn as stopped', async () => {
  t3Quiet();
  const t = aTask();
  snap('cancelled', null, { last_done: stamp(Date.now() - tasks.CANCEL_GRACE_MS - SECOND_MS) });
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('stopped');
  expect(bot.text()).toContain('Stopped');
});

const ago = (ms: number) => stamp(Date.now() - ms);

test('a run interrupted with no restart around is its owner stopping it in T3: stopped, no grace', async () => {
  t3Quiet();
  const t = aTask();
  snap('interrupted', null, {
    last_done: ago(RESTART_CUT_MS + 5 * SECOND_MS),
    interrupted_at: ago(RESTART_CUT_MS + 5 * SECOND_MS),
    interrupted_cut: 'owner',
  });
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('stopped');
});

test('an interrupt after the server started and under the window ago is unsure: the turn looks again', async () => {
  t3Quiet();
  const t = aTask();
  snap('interrupted', null, {
    last_done: ago(5 * SECOND_MS),
    interrupted_at: ago(5 * SECOND_MS),
    interrupted_cut: 'unsure',
  });
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
});

test('a run interrupted right after a T3 restart is held for T3 to resume it, then stopped once the grace is over', async () => {
  t3Quiet();
  const t = aTask();
  snap('interrupted', null, {
    last_done: ago(20 * SECOND_MS),
    interrupted_at: ago(20 * SECOND_MS),
    interrupted_cut: 'restart',
  });
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  snap('interrupted', null, {
    last_done: ago(RESUME_GRACE_MS + SECOND_MS),
    interrupted_at: ago(RESUME_GRACE_MS + SECOND_MS),
    interrupted_cut: 'restart',
  });
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('stopped');
});

test("the owner's stop through the companion is never read as a restart's cut, even right after a restart", async () => {
  t3Quiet();
  const t = aTask();
  snap('', null, { running: true });
  const stop = spyOn(t3, 'stop').mockResolvedValue({ ok: true });
  spyOn(t3, 'settles').mockResolvedValue(false); // T3 slow to show it settled: not told stopped yet
  expect(await tasks.stopByOwner(t)).toContain('still shows it running');
  expect(stop).toHaveBeenCalled();
  expect(t.stop_cause).toBe('agentlab');
  snap('interrupted', null, {
    last_done: ago(5 * SECOND_MS),
    interrupted_at: ago(5 * SECOND_MS),
    interrupted_cut: 'restart',
  }); // just restarted
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('stopped'); // its own pass ends it at once
});

test("the owner's stop from the hub stops the chat and its helpers, and the turn is stopped once T3 settles them", async () => {
  t3Quiet();
  const t = aTask();
  snap('completed', null, { workers: [['T_HELPER', 'lane', true]] });
  const stop = spyOn(t3, 'stop').mockResolvedValue({ ok: true });
  const settles = spyOn(t3, 'settles').mockResolvedValue(false);
  expect(await tasks.stopByOwner(t)).toContain('still shows it running');
  expect(machine.running(t)).toBe(true); // not said stopped on T3 taking the stop alone
  settles.mockResolvedValue(true);
  expect(await tasks.stopByOwner(t)).toBe('');
  expect(stop.mock.calls.map((c) => c[0])).toEqual([t.thread, 'T_HELPER', t.thread, 'T_HELPER']);
  expect(machine.outcome(t)).toBe('stopped');
  expect(t.retry?.count).toBe(0);
  expect(await tasks.stopByOwner(t)).toBe(''); // over already: nothing to stop
  stop.mockResolvedValue({ ok: false, error: 'T3 is down' });
  machine.beginTurn(t, 'owner', 'thread');
  expect(await tasks.stopByOwner(t)).toContain('T3 refused the stop (T3 is down)');
  expect(machine.running(t)).toBe(true);
});

test("the hub's stop of a task that already ended, or that is unknown, is a quiet no-op", async () => {
  t3Quiet();
  const t = aTask({ running: false, outcome: 'stopped' });
  const stop = spyOn(t3, 'stop').mockResolvedValue({ ok: true });
  const logged = spyOn(COMP, 'event');
  await asks.stop(key(t.channel, t.thread_ts));
  await asks.stop('C9:no.such:review-x-1-stamp');
  expect(stop).not.toHaveBeenCalled();
  expect(logged.mock.calls.filter((c) => c[0] === 'failed')).toEqual([]);
  expect(machine.outcome(t)).toBe('stopped');
});

// t3.snapshot() of a turn under way (status null) or ended, whose latest ask was typed in T3 (or not: null).
function midTurn(typed: string | null, status: string | null = null, answer: string | null = null): void {
  if (status) snap(status, answer, { typed });
  else snap('', null, { running: true, typed });
}

test('a message typed in T3 mid-turn takes the turn there and nothing reaches Slack unless the agent sends it', async () => {
  t3Quiet();
  const told: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    told.push(msg);
    return Promise.resolve({ ok: true });
  });
  const t = aTask();
  midTurn('Why the PR title change');
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(machine.inT3(t)).toBe(true);
  expect(t.line).toBeNull();
  expect(bot.text()).toContain('continued in T3'); // its thinking line says where the answer is
  expect(told).toEqual([]); // the task's prompt already says its answer then stays in T3
  const before = bot.messages.length;
  midTurn('Why the PR title change', 'completed', "I didn't rename #6832.");
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('answered');
  expect(bot.messages).toHaveLength(before);
  expect(bot.text()).not.toContain('6832');
  expect(ledger.items(t)).toEqual([]);
});

test('a bare continue typed in T3 keeps the turn in Slack', async () => {
  t3Quiet();
  const t = aTask();
  await answers(t, 'Found it: she was signed out.');
  midTurn('Continue', 'completed', 'Found it: she was signed out.');
  await tasks.tick(t);
  expect(machine.inT3(t)).toBe(false);
  expect(bot.text()).toContain('Found it');
});

test('after a T3 turn the next Slack message is answered in Slack', async () => {
  t3Quiet();
  const t = aTask();
  midTurn('Why the PR title change', 'completed', "I didn't rename #6832.");
  await tasks.tick(t);
  expect(machine.inT3(t)).toBe(true);
  expect(machine.running(t)).toBe(false);
  await tasks.followUp(t, 'deploy it to prod', null, '9.7', 'thread');
  expect(machine.running(t)).toBe(true);
  expect(machine.inT3(t)).toBe(false);
  await answers(t, 'Deployed.');
  midTurn(null, 'completed', 'Deployed.'); // the companion's own send
  await tasks.tick(t);
  expect(bot.text()).toContain('Deployed.');
  expect(bot.text()).not.toContain('6832');
  expect(kinds(t, 'kind', 'to', 'text')).toEqual([['message', 'thread', 'Deployed.']]);
});

test('a turn the owner typed in T3 is answered there: never asked to answer the chat', async () => {
  t3Quiet();
  const sent = followUps();
  const t = aTask();
  midTurn('Why the PR title change');
  await tasks.tick(t); // the owner took the turn over in T3
  expect(machine.inT3(t)).toBe(true);
  midTurn('Why the PR title change', 'completed', "I didn't rename #6832.");
  await tasks.tick(t);
  expect(sent).toEqual([]);
  expect(machine.outcome(t)).toBe('answered');
  expect(machine.nudgedAt(t)).toBe('');
});

test('a review turn is never asked to answer: its thread gets no message of the agent', async () => {
  t3Quiet();
  const sent = followUps();
  const review = { id: 'example/app#57', title: 'group trees', author: 'Alex-GH', asked_by: [] };
  const t = aTask({ extra: { review } });
  snap('completed', 'Looks fine.');
  await tasks.tick(t);
  expect(sent).toEqual([]);
  expect(machine.running(t)).toBe(false);
});

test("a message sent before the escalation does not stand for the default model's run", async () => {
  t3Quiet();
  const sent = followUps();
  spyOn(t3, 'escalate').mockResolvedValue({ ok: true });
  const t = aTask({ extra: { model: 'standard' } });
  await agentSends(t, [
    { type: 'message', to: 'thread', text: 'On it: handing this to the stronger model.' },
    { type: 'escalate', why: 'needs a code change' },
  ]);
  snap('completed', 'Fixed it.', { requested: after(t.escalated ?? '') }); // the default model's run began and ended
  await tasks.tick(t);
  expect(sent.at(-1)).toContain('You sent nothing to');
  expect(machine.running(t)).toBe(true);
});

test('a turn or a case start a restart cut goes on without a failure once T3 has its chat, and starts over before', () => {
  const start = { kind: 'start', thread: '' } as TurnData;
  expect(resumeTurn(start)).toBe('again');
  expect(resumeTurn({ ...start, thread: 'T_1' } as TurnData)).toBe('continues'); // the chat this start opened
  const send = { kind: 'send', sent: false } as TurnData;
  expect(resumeTurn(send)).toBe('again');
  expect(resumeTurn({ ...send, sent: true } as TurnData)).toBe('continues'); // T3 has the message
  const caseStart = { thread: '' } as errands.CaseStart; // an errand's or a vacation reply's start
  expect(errands.resumeStart(caseStart)).toBe('again');
  expect(errands.resumeStart({ ...caseStart, thread: 'T_1' })).toBe('continues'); // a retry never starts another chat
});

test('a default model that sends nothing after an escalation is asked once, like any turn', async () => {
  t3Quiet();
  const sent = followUps();
  spyOn(t3, 'escalate').mockResolvedValue({ ok: true });
  const t = aTask({ extra: { model: 'standard' } });
  await agentSends(t, [{ type: 'escalate', why: 'needs a code change' }]);
  expect(sent).toHaveLength(1);
  snap('completed', 'Fixed it.', { requested: after(t.escalated ?? '') }); // the default model's run began and ended
  await tasks.tick(t);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain('You sent nothing to');
  expect(machine.running(t)).toBe(true);
});
