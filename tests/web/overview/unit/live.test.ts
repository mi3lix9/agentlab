import { expect, test } from 'vitest';
import type { NowAgent, RunningChat } from '@agentlab/core/hub';
import { outsideRuns } from '@/features/overview/hooks/live';

const chat = (title: string): RunningChat => ({
  thread: title,
  title,
  since: 0,
  waiting: false,
  background: false,
  link: '',
});
const agent = (chats: RunningChat[], running = chats.length, background = 0) =>
  ({ name: 'netzero', chats, running, background, waiting: 0 }) as unknown as NowAgent;

test("bug 10: a Docket run's chat is left to its issue's card, so the agent shows only what else runs", () => {
  const run = chat('ENG-6250 Agents docs refactor');
  expect(outsideRuns(agent([run]), new Set(['ENG-6250']))).toEqual({ own: [], left: 0 });
  const other = chat('Fix the login redirect');
  expect(outsideRuns(agent([run, other]), new Set(['ENG-6250']))).toEqual({ own: [other], left: 1 });
  expect(outsideRuns(agent([run], 1, 1), new Set(['ENG-6250']))).toEqual({ own: [], left: 1 });
  expect(outsideRuns(agent([run]), new Set())).toEqual({ own: [run], left: 1 });
});
