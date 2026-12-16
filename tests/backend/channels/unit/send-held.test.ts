// A send the channel holds for its turn (its minute is full) is the same send, slower: the sender waits for the chat app's
// answer, so nothing is recorded as failed meanwhile and its case is not in Needs you; it is recorded as sent once it
// goes. One the chat app refuses is recorded as failed, and its case needs the owner, as before.
import { fresh, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { messages } from '@agentlab/platform/companion/tables';
import { and, eq } from 'drizzle-orm';
import { chat, send, useSlack } from '#backend/src/features/channels/index.ts';
import { needsWhere } from '#backend/src/features/companions/utils/companion-db.ts';
import { schema } from '#backend/src/features/tasks/index.ts';
import { COMP } from '#tests/backend/support/companion/env.ts';

const { tasks } = schema;
const CASE = 'case-held';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  COMP.db.delete(messages).run();
  const now = Date.now();
  COMP.db
    .insert(tasks)
    .values({
      id: CASE,
      title: 'A colleague asked',
      kind: 'task',
      status: 'working',
      party: 'colleague',
      phase: 'answered',
      createdMs: now,
      updatedMs: now,
    })
    .run();
});
afterEach(() => {
  mock.restore();
  COMP.db.delete(messages).run();
  COMP.db.delete(tasks).where(eq(tasks.id, CASE)).run();
});

const recorded = () => COMP.db.select().from(messages).all();
const needing = () =>
  COMP.db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, CASE), needsWhere()))
    .all()
    .map((t) => t.id);
const reply = () =>
  send({
    source: 'message',
    task: CASE,
    to: 'Alex',
    title: 'The answer',
    channel: 'D_OWNER',
    thread: null,
    audience: 'owner',
  });

test('a send waiting for its turn is not a failed message and its case is not in Needs you; it is sent once it goes', async () => {
  let release: (ts: string) => void = () => undefined;
  let waiting: () => void = () => undefined;
  const asked = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  spyOn(chat, 'post').mockImplementation(
    () =>
      new Promise<string | null>((resolve) => {
        release = resolve;
        waiting();
      }),
  );
  const sending = reply();
  await asked;
  expect(recorded()).toEqual([]);
  expect(needing()).toEqual([]);
  release('9.1');
  expect(await sending).toBe('9.1');
  expect(recorded()).toMatchObject([{ ok: true, task: CASE, ts: '9.1' }]);
  expect(needing()).toEqual([]);
});

test('a send the chat app refuses is a failed message and its case needs the owner', async () => {
  spyOn(chat, 'post').mockResolvedValue(null);
  spyOn(chat, 'lastError').mockReturnValue('not sent: more than 5 new conversations an hour on this channel');
  expect(await reply()).toBeNull();
  expect(recorded()).toMatchObject([{ ok: false, task: CASE }]);
  expect(needing()).toEqual([CASE]);
});
