import { OWNER, bot, fresh, press } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { chat } from '#backend/src/features/channels/index.ts';
import * as errands from '#backend/src/features/cases/utils/errands.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import * as cases from '#backend/src/features/cases/utils/cases.ts';
import {
  jobs,
  ledger,
  settled,
  state,
  tasking as tasks,
  type Json,
  type Request,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { knowName } from '#tests/backend/support/companion/helpers-decisions.ts';

let prompts: string[] = [];

beforeEach(async () => {
  mock.restore();
  await fresh();
  await knowName('U_ALEX');
  prompts = [];
  spyOn(t3, 'startThread').mockImplementation((_project, _title, prompt) => {
    prompts.push(prompt);
    return Promise.resolve(['T_ERRAND', '']);
  });
});

const FILE: Json = { id: 'F_NOTES', name: 'notes.pdf', url_private: 'https://files.invalid/notes.pdf' };

const request = (over: Partial<Request> = {}): Request => ({
  ch: 'D_ALEX',
  ts: '700.0001',
  thread_ts: null,
  user: 'U_ALEX',
  im: true,
  texts: ['can you look at the attached notes?'],
  files: [],
  tagged: true,
  ...over,
});

const failedRuns = () => jobs.inlineRuns().filter((r) => r.name === 'errand' && r.error);
const lastUpdate = (): string => JSON.stringify(bot.updates.at(-1));

test('an errand with a file downloads it through the channels service, never the companions own Slack transport', async () => {
  const routed = spyOn(chat, 'download').mockResolvedValue(['/agent/files/req-notes/notes.pdf']);
  await errands.start(request({ files: [FILE] }));
  await settled();
  expect(routed).toHaveBeenCalledWith([FILE], 'req-D_ALEX-7000001');
  expect(prompts[0]).toContain('/agent/files/req-notes/notes.pdf');
  expect(Object.keys(state.tasks)).toHaveLength(1);
});

test('a start that throws leaves a failed card with Retry and a failed job, and keeps the messages', async () => {
  spyOn(t3, 'startThread').mockResolvedValue([null, 'the agent is not answering']);
  await errands.start(request());
  await settled();
  const run = failedRuns().at(0);
  expect(run?.error).toContain('the agent is not answering');
  expect(JSON.stringify(run?.data)).toContain('can you look at the attached notes?');
  const card = lastUpdate();
  expect(card).toContain("I couldn't start on this: the agent is not answering");
  expect(card).toContain('case_retry');
  expect(card).not.toContain('errand_stop');
  expect(Object.keys(state.tasks)).toEqual([]);
});

test('a start that fails before the card is posted still fails the job, and posts no card', async () => {
  spyOn(bot.chat, 'postMessage').mockRejectedValueOnce(new Error('ratelimited'));
  await errands.start(request());
  await settled();
  expect(failedRuns().at(0)?.error).toContain('ratelimited');
  expect(bot.messages).toEqual([]);
});

test('Retry on the failed card runs the start again on the same card with the same messages', async () => {
  const started = spyOn(t3, 'startThread');
  started.mockResolvedValueOnce([null, 'the agent is not answering']);
  await errands.start(request());
  await settled();
  const id = failedRuns().at(0)?.id ?? '';
  expect(bot.messages).toHaveLength(1);
  started.mockResolvedValue(['T_ERRAND', '']);
  await press({
    user: { id: OWNER },
    actions: [{ action_id: 'case_retry', value: id }],
    channel: { id: 'D_OWNER' },
    message: { ts: '1.0' },
  });
  expect(failedRuns()).toEqual([]);
  expect(
    bot
      .actions()
      .flat()
      .filter((a) => a === 'errand_stop'),
  ).toHaveLength(1); // the card is taken up again, not posted twice
  expect(lastUpdate()).toContain('errand_stop');
  expect(started.mock.calls.at(-1)?.[2]).toContain('can you look at the attached notes?');
  expect(Object.values(state.tasks).map((t) => t.thread)).toEqual(['T_ERRAND']);
});

test('only the owner can press Retry', async () => {
  spyOn(t3, 'startThread').mockResolvedValue([null, 'the agent is not answering']);
  await errands.start(request());
  await settled();
  const id = failedRuns().at(0)?.id ?? '';
  await press({
    user: { id: 'U_SOMEONE' },
    actions: [{ action_id: 'case_retry', value: id }],
    channel: { id: 'D_OWNER' },
    message: { ts: '1.0' },
  });
  expect(failedRuns()).toHaveLength(1);
});

test('an attempt that fails after the chat started is retried without a second chat, task or join', async () => {
  const started = spyOn(t3, 'startThread');
  spyOn(tasks, 'postLine').mockRejectedValueOnce(new Error('slack is down'));
  await errands.start(request());
  await settled();
  expect(failedRuns().at(0)?.error).toContain('slack is down');
  expect(started).toHaveBeenCalledTimes(1);
  expect(Object.keys(state.tasks)).toEqual([]);
  await press({
    user: { id: OWNER },
    actions: [{ action_id: 'case_retry', value: failedRuns().at(0)?.id ?? '' }],
    channel: { id: 'D_OWNER' },
    message: { ts: '1.0' },
  });
  expect(failedRuns()).toEqual([]);
  expect(started).toHaveBeenCalledTimes(1); // the kept chat is taken up, not started again
  const [task, ...more] = Object.values(state.tasks);
  expect([task?.thread, more]).toEqual(['T_ERRAND', []]);
  expect(ledger.items(task as Task).filter((i) => i.kind === 'in')).toHaveLength(1);
});

test('a failure after the case is tracked belongs to the case: the job is done and nothing starts again', async () => {
  const started = spyOn(t3, 'startThread');
  spyOn(cases, 'heard').mockImplementationOnce(() => {
    throw new Error('the ledger refused it');
  });
  await errands.start(request());
  await settled();
  expect(failedRuns()).toEqual([]);
  expect(started).toHaveBeenCalledTimes(1);
  expect(Object.keys(state.tasks)).toHaveLength(1);
  expect(JSON.stringify(bot.updates)).not.toContain('case_retry');
});
