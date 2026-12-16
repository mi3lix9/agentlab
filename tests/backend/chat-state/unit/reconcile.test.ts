// The reconcile pass over many chats, the chats nothing is wanted of, the refused ones, and the draft revisions' chats.
import { chatsSettled, chatsWoken, fresh, setFeatures } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { events } from '@agentlab/platform/companion/tables';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { aTask } from '#tests/backend/support/companion/helpers-tasks.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { chatState, ChatStateService } from '#backend/src/features/chat-state/index.ts';
import { chatStates } from '#backend/src/features/chat-state/schema.ts';
import { SETTLED_FOR_MS } from '#backend/src/features/chat-state/utils/manager.ts';
import { useService } from '#backend/src/core/companion-runtime.ts';
import { chatSteps } from '#backend/src/features/conversations/index.ts';
import { eventRow } from '#backend/src/features/companions/utils/companion-db.ts';
import { keyOf, machine, settled, state, type Task } from '#backend/src/features/tasks/index.ts';

const CATCH_UP = 'chat-state-catch-up';

beforeEach(async () => {
  await fresh();
  COMP.db.delete(events).run();
  COMP.db.delete(chatStates).run();
  COMP.markDone(CATCH_UP);
  delete state.drafts['d1'];
  delete state.drafts['p'];
});

const row = (thread: string) => useService(ChatStateService, (s) => s.get(thread));

function chatting(thread: string, over: Parameters<typeof aTask>[0] = {}): Task {
  const task = aTask({
    running: true,
    ...over,
    extra: { thread, thread_ts: `${thread}.1`, trigger_ts: `${thread}.1`, ...over.extra },
  });
  chatState.track(thread, { type: 'task', key: keyOf(task) });
  return task;
}

test('chats that are active and stay so never crowd a finished chat out of the reconcile pass', async () => {
  state.drafts['p'] = { status: 'pending' }; // a draft that waits on its owner: its chats are right as they are
  for (let i = 0; i < 250; i += 1) chatState.track(`T_WAIT${i}`, { type: 'draft', key: `p#${i}` });
  chatting('T_DONE', { running: false, outcome: 'answered' }); // the newest chat, and a finished one
  await chatState.reconcile();
  await chatState.reconcile();
  expect(chatsSettled).toEqual(['T_DONE']);
  expect(chatsWoken).toEqual([]);
});

test('a chat its record wants nothing of is looked at once a day, not on every pass', async () => {
  setFeatures('slack', { auto_settle: false });
  chatting('T_OFF', { running: false, outcome: 'answered' });
  await chatState.reconcile();
  expect(row('T_OFF')?.state).toBe('ownerless');
  const at = (since: number) => useService(ChatStateService, (s) => s.open(since, 200)).map((r) => r.threadId);
  expect(at(Date.now() - SETTLED_FOR_MS)).not.toContain('T_OFF');
  expect(at(Date.now() + 1)).toContain('T_OFF'); // a day on
  // the owner turns settling on again: the next look after that day settles it
  setFeatures('slack', { auto_settle: true });
  COMP.db
    .update(chatStates)
    .set({ checkedMs: Date.now() - 2 * SETTLED_FOR_MS })
    .where(eq(chatStates.threadId, 'T_OFF'))
    .run();
  await chatState.reconcile();
  expect(chatsSettled).toEqual(['T_OFF']);
});

test('a chat the agent refused is tried again after a day, and settled once the agent lets it', async () => {
  const refuse = spyOn(t3, 'settle').mockResolvedValue({
    ok: false,
    error: 'not a chat this companion started',
    refused: true,
  });
  const task = chatting('T_OLD');
  machine.endTurn(task, 'answered');
  await settled();
  expect(row('T_OLD')?.state).toBe('refused');
  await chatState.reconcile();
  expect(refuse).toHaveBeenCalledTimes(1); // not again the same day
  spyOn(t3, 'settle').mockResolvedValue({ ok: true });
  COMP.db
    .update(chatStates)
    .set({ checkedMs: Date.now() - 2 * SETTLED_FOR_MS })
    .where(eq(chatStates.threadId, 'T_OLD'))
    .run();
  await chatState.reconcile();
  expect(row('T_OLD')?.state).toBe('settled');
});

test('a record that moves on while a chat waits for T3 to show it idle is not settled from the old phase', async () => {
  const task = chatting('T_MOVED');
  spyOn(t3, 'hasOpenRun').mockResolvedValue(true);
  spyOn(t3, 'settles').mockImplementation(() => {
    machine.beginTurn(task, 'owner', 'thread'); // the owner writes again while the manager waits
    return Promise.resolve(true);
  });
  machine.endTurn(task, 'answered');
  await settled();
  expect(chatsSettled).toEqual([]);
  expect(row('T_MOVED')).toMatchObject({ state: 'active' });
});

test('a draft revised again does not wake the chats of its older revisions', async () => {
  state.drafts['d1'] = { status: 'posted', revision: 2, chat: 2 };
  chatState.track('T_R1', { type: 'draft', key: 'd1#1' });
  chatState.track('T_R2', { type: 'draft', key: 'd1#2' });
  await chatState.changed('d1');
  expect(chatsSettled.toSorted()).toEqual(['T_R1', 'T_R2']); // posted: every revision's chat is done
  // revised again: a third chat opens and the draft is being revised
  state.drafts['d1'] = { status: 'revising', revision: 2, chat: 3 };
  chatState.track('T_R3', { type: 'draft', key: 'd1#3' });
  await chatState.changed('d1');
  expect(chatsWoken).toEqual([]);
  expect(row('T_R1')?.state).toBe('settled');
  expect(row('T_R2')?.state).toBe('settled');
  expect(row('T_R3')?.state).toBe('active');
  // posted again: the newest chat settles, the older ones stay as they were
  state.drafts['d1'] = { status: 'posted', revision: 3, chat: 3 };
  await chatState.changed('d1');
  expect(chatsSettled.toSorted()).toEqual(['T_R1', 'T_R2', 'T_R3']);
});

test('a draft whose posting was missed is settled by the reconcile pass, each revision once', async () => {
  state.drafts['d1'] = { status: 'discarded', revision: 1, chat: 1 };
  chatState.track('T_R0', { type: 'draft', key: 'd1#0' });
  chatState.track('T_R1', { type: 'draft', key: 'd1#1' });
  await chatState.reconcile();
  await chatState.reconcile();
  expect(chatsSettled.toSorted()).toEqual(['T_R0', 'T_R1']);
});

test('the manager’s changes of any case read back as the steps of its chat', async () => {
  const task = chatting('T_STEPS');
  machine.endTurn(task, 'answered');
  await settled();
  machine.beginTurn(task, 'owner', 'thread');
  await settled();
  const happened = COMP.db
    .select()
    .from(events)
    .where(eq(events.task, keyOf(task)))
    .all()
    .map(eventRow);
  const steps = chatSteps(happened);
  expect(steps.map((s) => [s.step, s.title])).toEqual([
    ['chat', 'Chat settled'],
    ['chat', 'Chat made active'],
  ]);
  expect(steps[0]?.outcome).toBe('it was answered');
  expect(chatSteps([])).toEqual([]);
});
