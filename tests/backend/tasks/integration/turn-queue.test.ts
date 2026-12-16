// The turns and outbox queues on a real Valkey (AGENTLAB_TEST_QUEUE): a start that fails while T3 is down retries and
// starts one chat, a re-run continues the checkpointed chat, an item is delivered once and before the turn's last words.
import { bot, fresh, got, ROUTE, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { connection } from '@agentlab/platform/queue';
import type { Worker } from 'bullmq';
import { chat } from '#backend/src/features/channels/index.ts';
import * as cases from '#backend/src/features/cases/utils/cases.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { deliverId, deliverJob, outbox } from '#backend/src/features/outbox/index.ts';
import {
  jobs,
  keyOf,
  ledger,
  machine,
  newTask,
  state,
  tasking as tasks,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { aTask, agentSends, snapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

const SOCKET = process.env['AGENTLAB_TEST_QUEUE'];
const FAST = { attempts: 3, backoff: { type: 'fixed', delay: 50 } }; // the default backoff waits 15 s and more

let workers: Worker[] = [];
let run = 0;

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

// A task whose chat is still to start, as tasks.start leaves it.
function starting(): Task {
  const t = newTask('C9', '9.1', '', 'Check the queue', 'C9-91', '9.1', null, ROUTE, { party: machine.partyOf() });
  machine.beginTurn(t, 'owner', 'thread');
  chat.heard('C9', '9.1', '9.1', machine.party(t).user); // the message that started it, as the listener heard it
  return t;
}

function startData(t: Task, opening: { ask: string; where: string; card: null; before: []; files: [] } | null = null) {
  return {
    kind: 'start' as const,
    task: keyOf(t),
    project: ROUTE.project,
    title: t.title,
    message: 'check the queue',
    fast: false,
    asker: 'Sam',
    chan: '',
    guest: '',
    opening,
  };
}

describe.skipIf(!SOCKET)('on a real queue', () => {
  beforeEach(async () => {
    await fresh();
    t3Quiet();
    jobs.useQueues(connection(SOCKET), `-tasks-${process.pid}-${++run}`);
    workers = jobs.startWorkers();
  });
  afterEach(async () => {
    for (const w of workers) await w.close();
    for (const q of jobs.queues()) await q.obliterate({ force: true });
    await jobs.closeQueues();
    mock.restore();
  });

  test('a start that fails while T3 is down retries and then starts one chat', async () => {
    const ids: string[] = [];
    spyOn(t3, 'startThread').mockImplementation((_p, _t, _m, requestId) => {
      ids.push(requestId);
      return Promise.resolve(ids.length === 1 ? [null, 'T3 is down'] : ['T_Q', '']);
    });
    const t = starting();
    const id = tasks.turnId(keyOf(t), '9.1');
    await jobs.enqueue(tasks.turnJob, startData(t), { jobId: id, ...FAST });
    await until('the chat', () => state.tasks[keyOf(t)]?.thread === 'T_Q');
    expect(ids).toEqual([id, id]); // the same request: the agent gives a retried start the chat the first one opened
    const job = await jobs.queue('turns').getJob(id);
    await until('the job to end', () => Boolean(job) && ids.length === 2);
    expect(await jobs.queue('turns').getJobState(id)).toBe('completed');
    expect(machine.running(got(state.tasks[keyOf(t)], 'task'))).toBe(true);
  });

  test('a start that never gets through ends failed, says so and leaves no task', async () => {
    spyOn(t3, 'startThread').mockResolvedValue([null, 'bridge down']);
    const t = starting();
    const id = tasks.turnId(keyOf(t), '9.1');
    await jobs.enqueue(tasks.turnJob, startData(t), { jobId: id, ...FAST });
    await until('the failure', () => !(keyOf(t) in state.tasks));
    expect(bot.text()).toContain("couldn't start the chat");
    expect(bot.text()).toContain('bridge down');
    // the job is marked failed just after its handler said so
    await until('the job to fail', async () => (await jobs.queue('turns').getJobState(id)) === 'failed');
  });

  test('a re-run continues the checkpointed chat instead of starting a second one', async () => {
    const started = spyOn(t3, 'startThread').mockResolvedValue(['T_Q', '']);
    let opened = 0;
    spyOn(cases, 'openCase').mockImplementation((task) => {
      opened += 1;
      if (opened === 1) {
        task.thread = ''; // the companion restarted before saving the chat it got
        return Promise.reject(new Error('Slack is down'));
      }
      return Promise.resolve();
    });
    const t = starting();
    const id = tasks.turnId(keyOf(t), '9.1');
    await jobs.enqueue(tasks.turnJob, startData(t, { ask: 'x', where: 'in a DM', card: null, before: [], files: [] }), {
      jobId: id,
      ...FAST,
    });
    await until('the second attempt', () => opened === 2);
    await until('the job to complete', () => state.tasks[keyOf(t)]?.thread === 'T_Q');
    expect(started).toHaveBeenCalledTimes(1);
    const job = (await jobs.queue('turns').getJob(id)) as { data: { thread: string } } | undefined;
    expect(job?.data.thread).toBe('T_Q');
  });

  test('a follow-up while T3 is down retries and reaches the chat once', async () => {
    let calls = 0;
    const sent: string[] = [];
    spyOn(t3, 'send').mockImplementation((_tid, msg) => {
      calls += 1;
      if (calls === 1) return Promise.resolve({ ok: false, error: 'T3 is down' });
      sent.push(msg);
      return Promise.resolve({ ok: true });
    });
    const t = starting();
    t.thread = 'T1';
    machine.endTurn(t, 'answered');
    const k = keyOf(t);
    const data = {
      kind: 'send' as const,
      task: k,
      ts: '9.5',
      text: 'and the dead letters',
      place: 'thread' as const,
      by: 'U_OWNER',
      other: false,
      decision: false,
      private: false,
    };
    await jobs.enqueue(tasks.turnJob, data, { jobId: tasks.turnId(k, '9.5'), ...FAST });
    await until('the message', () => sent.length === 1 && machine.running(got(state.tasks[k], 'task')));
    await jobs.enqueue(tasks.turnJob, data, { jobId: tasks.turnId(k, '9.5'), ...FAST }); // the same message again
    await Bun.sleep(200);
    expect(sent).toEqual(['and the dead letters']);
  });

  test("a follow-up to a chat the agent says isn't this companion's fails at once and says so", async () => {
    const send = spyOn(t3, 'send').mockResolvedValue({
      ok: false,
      error: 'not a chat this companion started',
      refused: true,
    });
    const t = starting();
    t.thread = 'T_OTHER';
    machine.endTurn(t, 'answered');
    const k = keyOf(t);
    const data = {
      kind: 'send' as const,
      task: k,
      ts: '9.6',
      text: 'and the dead letters',
      place: 'thread' as const,
      by: 'U_OWNER',
      other: false,
      decision: false,
      private: false,
    };
    const id = tasks.turnId(k, '9.6');
    await jobs.enqueue(tasks.turnJob, data, { jobId: id, ...FAST });
    await until('the job to fail', async () => (await jobs.queue('turns').getJobState(id)) === 'failed');
    expect(send).toHaveBeenCalledTimes(1); // never tried again
    expect(bot.text()).toContain("can't reach this conversation's chat");
    expect(bot.text()).toContain('Start a new conversation with me');
  });

  test("the turn's end waits for its items still being delivered, and the agent's last words are never posted", async () => {
    const t = aTask({ extra: { channel: 'C_TECH', thread_ts: '310.1', outbox: 'C_TECH-3101', line: null } });
    mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
    spyOn(t3, 'snapshot').mockImplementation(snapshot('completed', 'All done: the dead letters are gone.'));
    const post = bot.chat.postMessage.bind(bot.chat);
    spyOn(bot.chat, 'postMessage').mockImplementation(async (kw) => {
      if (String(kw['text']).includes('Purged')) await Bun.sleep(400); // Slack slow on the agent's message
      return post(kw);
    });
    const inThread = () => bot.messages.filter((m) => m['thread_ts'] === '310.1').map((m) => String(m['text']));
    await agentSends(t, [{ type: 'message', to: 'thread', text: 'Purged 42 dead letters' }]);
    await Bun.sleep(100);
    await tasks.tick(t); // the turn ended in T3 while its message is still on its way
    expect(machine.running(t)).toBe(true);
    expect(inThread().some((s) => s.includes('Purged'))).toBe(false); // not out yet: the turn is held for it
    await until('the pass to finish the turn', async () => {
      await tasks.tick(t);
      return !machine.running(t);
    });
    const said = inThread();
    expect(said.filter((s) => s.includes('Purged'))).toHaveLength(1); // delivered once, before the turn closed
    expect(machine.outcome(t)).toBe('answered');
    expect(said.some((s) => s.includes('All done'))).toBe(false); // the agent's last words go nowhere
  });

  test('items are delivered in the order the agent wrote them, and the turn ends after the last', async () => {
    const t = aTask({ extra: { channel: 'C_TECH', thread_ts: '311.1', outbox: 'C_TECH-3111', line: null } });
    mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
    spyOn(t3, 'snapshot').mockImplementation(snapshot('completed', 'Both are out.'));
    const post = bot.chat.postMessage.bind(bot.chat);
    spyOn(bot.chat, 'postMessage').mockImplementation(async (kw) => {
      if (String(kw['text']).includes('First')) await Bun.sleep(300); // the first is the slow one
      return post(kw);
    });
    const inThread = () => bot.messages.filter((m) => m['thread_ts'] === '311.1').map((m) => String(m['text']));
    await agentSends(t, [
      { type: 'message', to: 'thread', text: 'First: the count' },
      { type: 'message', to: 'thread', text: 'Second: the cause' },
    ]);
    await until('the turn to end', async () => {
      await tasks.tick(t);
      return !machine.running(t);
    });
    const said = inThread();
    expect(said.findIndex((s) => s.includes('First'))).toBeGreaterThanOrEqual(0);
    expect(said.findIndex((s) => s.includes('First'))).toBeLessThan(said.findIndex((s) => s.includes('Second')));
    expect(said.some((s) => s.includes('Both are out'))).toBe(false);
  });

  test('a deliver job is not sent twice for the same item', async () => {
    const t = newTask('C_TECH', '300.1', 'T1', 'logo', 'C_TECH-3001', '300.1', null, ROUTE, {
      party: machine.partyOf(),
    });
    machine.beginTurn(t, 'owner', 'thread');
    mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
    const inThread = () => bot.messages.filter((m) => m['channel'] === 'C_TECH' && m['thread_ts'] === '300.1');
    await agentSends(t, [{ type: 'message', to: 'thread', text: 'Release today!' }]);
    await until('the post', () => inThread().length === 1 && ledger.items(t)[0]?.state === 'sent');
    const it = got(ledger.items(t)[0], 'item');
    await jobs.enqueue(deliverJob, { task: keyOf(t), item: it.id }, { jobId: deliverId(keyOf(t), it.id) });
    await jobs.enqueue(deliverJob, { task: keyOf(t), item: it.id }, { jobId: `${deliverId(keyOf(t), it.id)}-again` });
    expect(await outbox.migrateUnsent()).toEqual([]);
    await Bun.sleep(300);
    expect(inThread()).toHaveLength(1);
  });
});
