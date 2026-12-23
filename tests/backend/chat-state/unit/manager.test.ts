import {
  OWNER,
  chatLists,
  chatsSettled,
  chatsWoken,
  fresh,
  listed,
  setFeatures,
} from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, spyOn, test } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import { VACATION_DIGEST_VIA, VACATION_TEAM_VIA, VACATION_VIA } from '@agentlab/core/vacation-rules';
import { events, meta } from '@agentlab/platform/companion/tables';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { aTask } from '#tests/backend/support/companion/helpers-tasks.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { chatState, ChatStateService } from '#backend/src/features/chat-state/index.ts';
import { useService } from '#backend/src/core/companion-runtime.ts';
import { keyOf, machine, save, schema, settled, tasking, type Task } from '#backend/src/features/tasks/index.ts';
import { chatStates } from '#backend/src/features/chat-state/schema.ts';

const CATCH_UP = 'chat-state-catch-up';

beforeEach(async () => {
  await fresh();
  COMP.db.delete(events).run();
  COMP.db.delete(chatStates).run();
  COMP.db.delete(schema.tasks).run(); // the first run reads all there are, also what another file left
  COMP.db.delete(meta).where(eq(meta.key, CATCH_UP)).run();
  COMP.markDone(CATCH_UP); // the first run's catch-up has its own tests
});

// A task with a T3 chat that the manager follows, in the middle of a turn.
function chatting(thread: string, over: Parameters<typeof aTask>[0] = {}): Task {
  const task = aTask({ running: true, ...over, extra: { thread, ...over.extra } });
  chatState.track(thread, { type: 'task', key: keyOf(task) });
  return task;
}

const traced = (task: Task): string[] =>
  COMP.db
    .select()
    .from(events)
    .where(and(eq(events.kind, 'trace'), eq(events.task, keyOf(task))))
    .all()
    .map((e) => `${e.title} (${(JSON.parse(e.detail ?? '{}') as { data?: { by?: string } }).data?.by})`);

const row = (thread: string) => useService(ChatStateService, (s) => s.get(thread));

test('a task chat is settled once, when its turn ends, and the trace says why', async () => {
  const task = chatting('T_A');
  machine.endTurn(task, 'answered');
  await settled();
  expect(chatsSettled).toEqual(['T_A']);
  expect(traced(task)).toEqual(['Chat settled (phase change)']);
  expect(row('T_A')).toMatchObject({ state: 'settled', ownerLeft: false });
  // the same phase again changes nothing
  await chatState.changed(keyOf(task));
  await chatState.reconcile();
  expect(chatsSettled).toEqual(['T_A']);
  expect(traced(task)).toHaveLength(1);
});

test('every kind of conversation made of a task settles when it is done', async () => {
  const kinds: [string, NonNullable<Parameters<typeof aTask>[0]>][] = [
    ['task', {}],
    ['errand', { kind: 'errand', who: 'U_ASKER' }],
    ['colleague case', { kind: 'colleague', who: 'U_ASKER' }],
    ['vacation reply', { kind: 'errand', who: 'U_ASKER', extra: { audit: tasking.audit(OWNER, VACATION_VIA) } }],
    ['team look', { extra: { audit: tasking.audit(OWNER, VACATION_TEAM_VIA) } }],
    ['digest', { extra: { audit: tasking.audit(OWNER, VACATION_DIGEST_VIA) } }],
  ];
  for (const [name, over] of kinds) {
    chatsSettled.length = 0;
    const task = chatting(`T_${name}`, {
      ...over,
      extra: { ...over.extra, thread_ts: `${name}.1`, trigger_ts: `${name}.1` },
    });
    machine.endTurn(task, 'answered');
    await settled();
    expect(`${name}: ${chatsSettled.join(',')}`).toBe(`${name}: T_${name}`);
  }
});

test('a chat that waits on the owner stays active; one that waits on someone else is settled', async () => {
  const mine = chatting('T_MINE');
  machine.endTurn(mine, 'asked'); // the agent asked the owner
  const theirs = chatting('T_THEIRS', {
    kind: 'colleague',
    who: 'U_ASKER',
    extra: { thread_ts: '8.1', trigger_ts: '8.1' },
  });
  theirs.turn = { ...theirs.turn, by: 'colleague', who: 'U_ASKER' };
  machine.endTurn(theirs, 'asked'); // it asked the colleague who wrote
  await settled();
  expect(chatsSettled).toEqual(['T_THEIRS']);
  expect(chatsWoken).toEqual([]);
});

test('a turn that is running is never touched: the chat waits for T3 to show it idle, and the reconcile job settles it', async () => {
  spyOn(t3, 'hasOpenRun').mockResolvedValue(true);
  spyOn(t3, 'settles').mockResolvedValue(false);
  const task = chatting('T_BUSY');
  machine.endTurn(task, 'answered');
  await settled();
  await chatState.reconcile();
  expect(chatsSettled).toEqual([]);
  spyOn(t3, 'hasOpenRun').mockResolvedValue(false);
  await chatState.reconcile();
  expect(chatsSettled).toEqual(['T_BUSY']);
  expect(traced(task)).toEqual(['Chat settled (reconcile)']);
});

test('the reconcile job fixes a finished chat that a missed event left active, also after a restart', async () => {
  const task = chatting('T_MISSED', { running: false, outcome: 'answered' }); // nothing was told: the row says active
  expect(chatsSettled).toEqual([]);
  await chatState.reconcile();
  expect(chatsSettled).toEqual(['T_MISSED']);
  expect(traced(task)).toEqual(['Chat settled (reconcile)']);
});

test('a chat the owner unsettled by hand stays as they left it until its record changes again', async () => {
  const task = chatting('T_OWN');
  machine.endTurn(task, 'answered');
  await settled();
  expect(chatsSettled).toEqual(['T_OWN']);
  chatLists.set('T_OWN', { ...listed('T_OWN'), settled: false }); // the owner opens it again in T3
  await chatState.reconcile();
  await chatState.reconcile();
  expect(chatsSettled).toEqual(['T_OWN']);
  expect(row('T_OWN')?.ownerLeft).toBe(true);
  // the record changes: the chat follows it again
  machine.beginTurn(task, 'owner', 'thread');
  await settled();
  machine.endTurn(task, 'answered');
  await settled();
  expect(chatsSettled).toEqual(['T_OWN', 'T_OWN']);
  expect(row('T_OWN')).toMatchObject({ state: 'settled', ownerLeft: false });
});

test('a chat the owner pinned or snoozed is not settled', async () => {
  const pinned = chatting('T_PIN');
  const snoozed = chatting('T_SNOOZE', { extra: { thread_ts: '8.1', trigger_ts: '8.1' } });
  chatLists.set('T_PIN', { ...listed('T_PIN'), pinned: true });
  chatLists.set('T_SNOOZE', { ...listed('T_SNOOZE'), snoozed: true });
  machine.endTurn(pinned, 'answered');
  machine.endTurn(snoozed, 'answered');
  await settled();
  await chatState.reconcile();
  expect(chatsSettled).toEqual([]);
});

test('a chat the owner settled by hand while it waited on them stays settled until its record changes', async () => {
  const task = chatting('T_HAND');
  machine.endTurn(task, 'asked');
  await settled();
  chatLists.set('T_HAND', { ...listed('T_HAND'), settled: true });
  await chatState.reconcile();
  expect(chatsWoken).toEqual([]);
  expect(row('T_HAND')?.ownerLeft).toBe(true);
});

test('a chat the manager settled is made active again when its record needs the owner again', async () => {
  const task = chatting('T_AGAIN');
  machine.endTurn(task, 'answered');
  await settled();
  expect(chatsSettled).toEqual(['T_AGAIN']);
  machine.beginTurn(task, 'owner', 'thread'); // T3 would unsettle it for the message; the fake T3 does not
  await settled();
  expect(chatsWoken).toEqual(['T_AGAIN']);
  expect(traced(task)).toEqual(['Chat settled (phase change)', 'Chat made active (phase change)']);
});

test('a paused chat stays active: settling it would cancel T3 carrying on by itself', async () => {
  const task = chatting('T_PAUSED');
  machine.pause(task, Date.now(), Date.now() + 60_000, 'run-1');
  await settled();
  await chatState.reconcile();
  expect(chatsSettled).toEqual([]);
});

test("turning off 'Settle each task chat' leaves a task's chat alone, but not an errand's", async () => {
  setFeatures('slack', { auto_settle: false });
  const task = chatting('T_OFF');
  const errand = chatting('T_ERRAND', {
    kind: 'errand',
    who: 'U_ASKER',
    extra: { thread_ts: '8.1', trigger_ts: '8.1' },
  });
  machine.endTurn(task, 'answered');
  machine.endTurn(errand, 'answered');
  await settled();
  expect(chatsSettled).toEqual(['T_ERRAND']);
});

test('a chat the agent does not let this companion settle is given up on, once', async () => {
  const refuse = spyOn(t3, 'settle').mockResolvedValue({
    ok: false,
    error: 'not a chat this companion started',
    refused: true,
  });
  const task = chatting('T_REFUSED');
  machine.endTurn(task, 'answered');
  await settled();
  await chatState.reconcile();
  await chatState.reconcile();
  expect(refuse).toHaveBeenCalledTimes(1);
  expect(row('T_REFUSED')?.state).toBe('refused');
  expect(traced(task)).toEqual([]);
});

test('an archived or deleted chat is never touched', async () => {
  chatLists.set('T_GONE', { ...listed('T_GONE'), closed: true });
  const task = chatting('T_GONE');
  machine.endTurn(task, 'answered');
  await settled();
  expect(chatsSettled).toEqual([]);
  expect(row('T_GONE')?.state).toBe('closed');
});

test('the first run settles the finished chats of the records from before, and records each like any other change', async () => {
  COMP.db.delete(meta).where(eq(meta.key, CATCH_UP)).run();
  const [a, b, c, working] = [
    aTask({ running: false, extra: { thread: 'T_OLD1', thread_ts: '1.1', trigger_ts: '1.1' } }),
    aTask({ running: false, outcome: 'failed', extra: { thread: 'T_OLD2', thread_ts: '2.1', trigger_ts: '2.1' } }),
    aTask({ running: false, extra: { thread: 'T_OLD3', thread_ts: '3.1', trigger_ts: '3.1' } }),
    aTask({ running: true, extra: { thread: 'T_WORKING', thread_ts: '4.1', trigger_ts: '4.1' } }),
  ];
  chatLists.set('T_OLD3', { ...listed('T_OLD3'), settled: true }); // the owner settled this one long ago
  save();
  await chatState.reconcile();
  expect(chatsSettled.toSorted()).toEqual(['T_OLD1', 'T_OLD2']);
  expect(traced(a)).toEqual(['Chat settled (catch-up)']);
  expect(traced(b)).toEqual(['Chat settled (catch-up)']);
  expect(traced(c)).toEqual([]);
  expect(traced(working)).toEqual([]);
  expect(row('T_OLD3')?.state).toBe('settled');
  expect(row('T_WORKING')?.state).toBe('active');
  // once: a second run does it no more
  chatsSettled.length = 0;
  chatLists.set('T_OLD1', { ...listed('T_OLD1'), settled: false });
  await chatState.reconcile();
  expect(chatsSettled).toEqual([]);
});

test('the reconcile job is a BullMQ scheduler on the companion queue, not a timer', async () => {
  const { SCHEDULES, schedule } = await import('#backend/src/features/companions/utils/pass.ts');
  const { jobs } = await import('#backend/src/features/tasks/index.ts');
  const calls: [string, { every: number }][] = [];
  spyOn(jobs, 'queue').mockReturnValue({
    upsertJobScheduler: (id: string, every: { every: number }) => {
      calls.push([id, every]);
      return Promise.resolve();
    },
  } as never);
  await schedule();
  expect(SCHEDULES.chatState.title).toBe('Fix chats left active');
  expect(calls.find(([id]) => id === 'every-chatState')?.[1]).toEqual({ every: SCHEDULES.chatState.everyMs });
});
