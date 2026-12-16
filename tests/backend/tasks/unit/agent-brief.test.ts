// What the agent is told when a task starts (the briefs feature), and what the owner's toggles on the hub change in it.
import {
  bot,
  fresh,
  IDLE_RECORD,
  setFeatures,
  setSettings,
  slack,
  t3Quiet,
} from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { useSlack } from '#backend/src/features/channels/index.ts';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';
import { briefs } from '#backend/src/features/briefs/index.ts';
import { tasking as tasks } from '#backend/src/features/tasks/index.ts';
import { aTask } from '#tests/backend/support/companion/helpers-tasks.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  spyOn(bot.conversations, 'history').mockResolvedValue({ ok: true, messages: [] });
});
afterEach(() => {
  mock.restore();
  projects.useProfiles(null);
});

let clock = 80;

// The brief of the chat a DM ask starts.
async function briefOf(text = 'how many open PRs?'): Promise<string> {
  t3Quiet();
  const briefs: string[] = [];
  spyOn(t3, 'startThread').mockImplementation((_p, _t, message) => {
    briefs.push(message);
    return Promise.resolve(['T_NEW', '']);
  });
  const ts = `${++clock}.1`;
  await tasks.start('D_OWNER', ts, ts, text);
  return briefs[0] ?? '';
}

test('every brief asks for reports, charts and exports as files', async () => {
  expect(await briefOf()).toContain('make it a file (PDF, PNG, XLSX or CSV)');
});

test('every brief asks for questions through the outbox, to whoever must answer, not in a question box', async () => {
  const brief = await briefOf();
  expect(brief).toContain('send the question through the outbox ("to": "thread") and end the turn');
  expect(brief).toContain('Do not use a question box (ask_user_question, AskUserQuestion or a similar tool)');
  expect(brief).not.toContain('plain text in your reply');
  const base = {
    ask: 'x',
    owner: 'Sam',
    conversation: briefs.conversationOf('C1', '5.1', { thread: true, msgs: [] }),
    lines: [],
    files: [],
    folder: 'f',
    channels: [],
    openPolls: [],
  };
  const colleague = briefs.task({ ...base, guest: 'Alex' });
  expect(colleague).toContain('send the question through the outbox ("to": "Alex", or "to": "owner" when only Sam can');
  const group = briefs.task({ ...base, guest: 'Alex', direct: true });
  expect(group).toContain('send the question through the outbox ("to": "Alex") and end the turn');
  for (const p of [colleague, group]) expect(p).not.toContain('plain text in your reply');
});

test('a turn with nothing to say is told to send no_action, in every brief and in the follow-up', async () => {
  const none = '"type": "no_action", "why": "<a few words>"';
  const base = {
    ask: 'x',
    owner: 'Sam',
    conversation: briefs.conversationOf('C1', '5.1', { thread: true, msgs: [] }),
    lines: [],
    files: [],
    folder: 'f',
    channels: [],
    openPolls: [],
  };
  const owner = await briefOf();
  const colleague = briefs.task({ ...base, guest: 'Alex' });
  const group = briefs.task({ ...base, guest: 'Alex', direct: true });
  for (const p of [owner, group]) expect(p).toContain(`nothing to say, send {${none}} and end the turn`);
  expect(colleague).toContain('{"type": "no_action", "why": "<a few words>"}: you have nothing to do or to say');
  for (const p of [owner, colleague, group]) expect(p).not.toContain('send nothing and end the turn');
  expect(briefs.nudge('Alex', 'box')).toContain(`nothing to say, send {${none}} and end the turn`);
});

test('with auto settle on, the chat is told to settle itself when a turn ends', async () => {
  setFeatures('slack', { auto_settle: false });
  expect(await briefOf()).not.toContain('t3_thread_organize');
  setFeatures('slack', { auto_settle: true });
  const brief = await briefOf();
  expect(brief).toContain('call t3_thread_organize with action "settle" and no threadId');
  expect(brief).toContain('Skip it when you end the turn on a question you need answered.');
});

test('with route by name on, an ask goes to another project only when it names it', async () => {
  const profile = (title: string, names: string[], vocab: string[]): projects.Profile => ({
    title,
    root: `/workspace/${title}`,
    names: new Set(names),
    vocab: new Set(vocab),
  });
  projects.useProfiles(
    () =>
      new Map([
        ['a', profile('nettrai', ['nettrai'], [])],
        ['b', profile('platform', ['platform'], ['improve', 'video'])],
      ]),
  );
  setSettings({ default_project: '/workspace/nettrai' });
  const asked = async (text: string): Promise<string> => {
    t3Quiet();
    const where: string[] = [];
    spyOn(t3, 'startThread').mockImplementation((project) => {
      where.push(project);
      return Promise.resolve(['T_NEW', '']);
    });
    const ts = `${++clock}.1`;
    await tasks.start('D_OWNER', ts, ts, text);
    return where[0] ?? '';
  };
  const topical = 'how to improve our video reach';
  expect(await asked(topical)).toBe('/workspace/platform');
  setFeatures('slack', { route_by_name: true });
  expect(await asked(topical)).toBe('/workspace/nettrai');
  expect(await asked('fix the platform login')).toBe('/workspace/platform');
});

test('an answer that cannot reach an open question box tells the owner to answer it in T3', async () => {
  t3Quiet();
  spyOn(t3, 'record').mockResolvedValue({ ...IDLE_RECORD, question: true });
  spyOn(t3, 'answer').mockResolvedValue({ ok: false, error: 'runtime_mode_escalation_denied' });
  const sent: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  });
  const t = aTask({ running: false });
  await tasks.followUp(t, 'the second one', null, '9.5', 'thread');
  expect(sent).toHaveLength(1); // the reply still reaches the chat
  expect(bot.text()).toContain('waiting on a question box in T3');
  expect(bot.text()).toContain('Answer it in the T3 app');
});
