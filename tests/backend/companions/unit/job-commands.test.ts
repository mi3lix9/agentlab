// The owner's job commands: read by code (no model, no T3), the owner's only, numbered by the chat's last listing, and
// a cancel of everything only after a yes.
import { OWNER, bot, fresh, receive, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { JobView } from '@agentlab/core/jobs';
import { useSlack } from '#backend/src/features/channels/index.ts';
import { jobCommands, routing } from '#backend/src/features/companions/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { tasking as tasks, type Json } from '#backend/src/features/tasks/index.ts';
import { knowPeople } from '#tests/backend/support/companion/helpers-routing.ts';

interface Act {
  label: string;
  queue: string;
  id: string;
  action: string;
  by: string;
}

let acts: Act[] = [];
let started: string[] = [];
let model = 0;

function job(id: string, name: string, state: JobView['state'], title: string, extra: Partial<JobView> = {}): JobView {
  return {
    queue: 'agent',
    id,
    name,
    title,
    state,
    attempt: 0,
    attempts: 8,
    nextTryAt: null,
    failedReason: null,
    progress: null,
    createdAt: Number(id.replace(/\D/g, '')) || 1,
    finishedAt: null,
    ...extra,
  };
}

function stack(label: string, list: JobView[]): jobCommands.Source {
  const api = {
    list: () => Promise.resolve({ jobs: list }),
    act: (i: { queue: string; id: string; action: string; by: string }) => {
      if (i.action === 'pause' && list.find((j) => j.id === i.id)?.state === 'active') {
        return Promise.reject(new Error('It is running: cancel it instead.'));
      }
      acts.push({ label, ...i });
      return Promise.resolve({ ok: true });
    },
  };
  return { label, api: () => api as unknown as ReturnType<jobCommands.Source['api']> };
}

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  await knowPeople();
  acts = [];
  started = [];
  model = 0;
  jobCommands.useSources([
    stack('agent', [
      job('m1', 'mention', 'active', 'Answer the tag on card 12'),
      job('p2', 'pipeline-step', 'delayed', 'Plan card 14', {
        why: 'the usage limit',
        nextTryAt: Date.now() + 3600_000,
      }),
      job('p3', 'pipeline-step', 'failed', 'Build card 9', { failedReason: 'T3 said no\nmore' }),
      job('d4', 'release', 'completed', 'Release a chat'),
    ]),
    stack('companion', [job('r5', 'review', 'waiting', 'Review acme/app#7', { queue: 'reviews' })]),
  ]);
  spyOn(tasks, 'start').mockImplementation((_ch, _tts, ts) => {
    started.push(ts);
    return Promise.resolve();
  });
  spyOn(t3, 'triage').mockImplementation(() => {
    model += 1;
    return Promise.resolve({ ok: false, text: '', error: 'no model in this test' });
  });
});

afterEach(() => {
  jobCommands.useSources(null);
  mock.restore();
});

let seq = 200;
async function say(text: string, who: string = OWNER, channel = 'D_OWNER'): Promise<string> {
  seq += 1;
  const ev: Json = { channel, ts: `${seq}.1`, user: who, text };
  const before = bot.messages.length;
  await receive((m) => routing.route(m), ev, channel !== 'D_OWNER');
  return bot.messages
    .slice(before)
    .map((m) => String(m['text']))
    .join('\n');
}

test('jobs lists the open and failed jobs of the agent and the companion, numbered, and nothing done', async () => {
  const said = await say('jobs');
  const lines = said.split('\n');
  expect(lines).toHaveLength(4);
  expect(lines[0]).toBe('1. Answer the tag on card 12: running');
  expect(lines[1]).toBe('2. Review acme/app#7: waiting');
  expect(lines[2]).toMatch(/^3\. Plan card 14: waiting for the usage limit until \d+:\d\d [AP]M$/);
  expect(lines[3]).toBe('4. Build card 9: failed: T3 said no');
  expect(started).toEqual([]);
  expect(model).toBe(0);
});

test('numbers are the last listing in that chat; each control goes to the stack that has the job', async () => {
  expect(await say('cancel 1')).toBe('Say jobs first, then use its numbers.');
  await say('jobs');
  expect(await say('cancel 2')).toBe('Cancelled: Review acme/app#7.');
  expect(await say('retry 4')).toBe('Retrying: Build card 9.');
  expect(await say('run 3')).toBe('Running now: Plan card 14.');
  expect(await say('pause 1')).toBe('Not Answer the tag on card 12: It is running: cancel it instead.');
  expect(await say('jobs resume 9')).toBe('No job 9 in the last list: say jobs to see it again.');
  // a running job is not said cancelled before its worker stopped it
  expect(await say('cancel 1')).toBe('Cancelling: Answer the tag on card 12 (its worker is stopping it).');
  expect(acts.pop()?.action).toBe('cancel');
  expect(acts).toEqual([
    { label: 'companion', queue: 'reviews', id: 'r5', action: 'cancel', by: 'the owner in Slack' },
    { label: 'agent', queue: 'agent', id: 'p3', action: 'retry', by: 'the owner in Slack' },
    { label: 'agent', queue: 'agent', id: 'p2', action: 'run-now', by: 'the owner in Slack' },
  ]);
  expect(started).toEqual([]);
  expect(model).toBe(0);
});

test('a job id works without a listing; words that are no job are a task as before', async () => {
  expect(await say('cancel p2')).toBe('Cancelled: Plan card 14.');
  await say('run pre-commit');
  await say('cancel all meetings tomorrow');
  await say('cancel all meetings');
  expect(started).toHaveLength(3);
  expect(acts.map((a) => a.id)).toEqual(['p2']);
});

test('cancel all asks first and cancels on yes; a yes with nothing asked is a message as any other', async () => {
  const asked = await say('cancel all');
  expect(asked).toBe(
    'Cancel these 3 jobs: Answer the tag on card 12; Review acme/app#7; Plan card 14? Say yes to cancel.',
  );
  expect(acts).toEqual([]);
  expect(await say('yes')).toBe(
    'Cancelled 2 jobs.\nCancelling: Answer the tag on card 12 (its worker is stopping it).',
  );
  expect(acts.map((a) => a.id)).toEqual(['m1', 'r5', 'p2']);
  await say('yes');
  expect(started).toHaveLength(1);
  expect(await say('cancel all reviews')).toBe('Cancel this job: Review acme/app#7? Say yes to cancel.');
  expect(await say('jobs cancel all errands')).toBe('No errands jobs to cancel.');
});

test("only the owner: anyone else's job words get them nothing of the jobs", async () => {
  const said = await say('<@BCOMPANION> jobs', 'U_ALEX', 'C1');
  expect(said).not.toContain('card');
  await say('<@BCOMPANION> cancel all', 'U_ALEX', 'C1');
  expect(acts).toEqual([]);
});

test('help, tagged in a channel too', async () => {
  expect(await say('<@BCOMPANION> help', OWNER, 'C1')).toBe(jobCommands.HELP);
});

test("a job command tagged in a channel is answered in the owner's DM, never in the channel others read", async () => {
  await say('<@BCOMPANION> jobs', OWNER, 'C1');
  const to = bot.messages.map((m) => m['channel']);
  expect(to.length).toBeGreaterThan(0);
  expect(to.every((c) => c === 'D_OWNER')).toBe(true);
  expect(await say('cancel 2', OWNER, 'D_OWNER')).toBe('Cancelled: Review acme/app#7.'); // the listing is the DM's
});

test('the words are read by code', () => {
  expect(jobCommands.parse('Jobs')).toEqual({ kind: 'list' });
  expect(jobCommands.parse('cancel 1, 3.')).toEqual({
    kind: 'act',
    verb: 'cancel',
    targets: ['1', '3'],
    forced: false,
  });
  expect(jobCommands.parse('run the tests')).toBeNull();
  expect(jobCommands.parse('pause all')).toBeNull();
  expect(jobCommands.parse('help me write this')).toBeNull();
  expect(jobCommands.parse('cancel all reviews')).toEqual({ kind: 'all', of: 'reviews', forced: false });
});
