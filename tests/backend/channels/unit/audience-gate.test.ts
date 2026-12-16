// The send layer checks who may read a message against the place it goes to, whoever sent it: an owner-only message is
// refused anywhere a colleague can read, a message for one person is refused where anyone but them and the owner reads,
// and what Leafy says to a thread is fit for whoever is in it. A refused message posts nothing, is recorded as refused with
// the reason, and returns null.
import { bot, fresh, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { messages } from '@agentlab/platform/companion/tables';
import { chat, note, send, upload, useSlack, type Aim, type Audience } from '#backend/src/features/channels/index.ts';
import { COMP } from '#tests/backend/support/companion/env.ts';

const ALEX = 'U_ALEX';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  COMP.db.delete(messages).run();
  await chat.openDm(ALEX); // the private chat Leafy opened for Alex
  bot.say('C_TECH', '300.1', '300.2', ALEX, 'a reply by Alex'); // Alex is in this thread
  bot.say('C_TECH', '300.3', '300.4', 'U_SAM', 'a reply by Sam'); // Alex is not in this one
});
afterEach(() => {
  mock.restore();
});

type Place = [string, string, string | null];
const PLACES: Place[] = [
  ["the owner's DM", 'D_OWNER', null],
  ["a thread in the owner's DM", 'D_OWNER', '5.1'],
  ['a channel thread the asker is in', 'C_TECH', '300.1'],
  ['a channel thread the asker is not in', 'C_TECH', '300.3'],
  ['a channel, no thread', 'C_TECH', null],
  ["the asker's DM", `D_${ALEX}`, null],
  ["another person's DM", 'D_U_SAM', null],
];

// where each audience may go: owner alone only to the owner's chat; the asker also where they are; thread anywhere
const ALLOWED: Record<Audience, string[]> = {
  owner: ["the owner's DM", "a thread in the owner's DM"],
  asker: ["the owner's DM", "a thread in the owner's DM", 'a channel thread the asker is in', "the asker's DM"],
  thread: PLACES.map(([name]) => name),
};

const aimOf = (audience: Audience, channel: string, thread: string | null): Aim =>
  audience === 'asker' ? { channel, thread, audience, person: ALEX } : { channel, thread, audience };

const sent = () => bot.messages.map((m) => String(m['channel']));
const recorded = () => COMP.db.select().from(messages).all();

for (const audience of ['owner', 'asker', 'thread'] as const) {
  for (const [name, channel, thread] of PLACES) {
    const fits = ALLOWED[audience].includes(name);
    test(`${audience} to ${name}: ${fits ? 'goes' : 'is refused'}`, async () => {
      const ts = await send({ source: 'reminder', to: 'x', title: 'A line', ...aimOf(audience, channel, thread) });
      if (fits) {
        expect(ts).toBeTruthy();
        expect(sent()).toEqual([channel]);
        expect(recorded()).toMatchObject([{ ok: true, channel }]);
      } else {
        expect(ts).toBeNull();
        expect(sent()).toEqual([]);
        expect(recorded()).toMatchObject([{ ok: false, channel, ts: null }]);
        expect(recorded()[0]?.why).toStartWith('refused: ');
      }
    });
  }
}

test('a message that says nothing of who may read it is refused, even where only the owner is', async () => {
  const bare = { source: 'reminder', to: 'x', title: 'A line', channel: 'D_OWNER', thread: null } as never;
  expect(await send(bare)).toBeNull();
  expect(sent()).toEqual([]);
  expect(recorded()[0]?.why).toBe('refused: it does not say who may read it');
});

test('a refused message runs none of its files and says nothing was landed', async () => {
  const ran = mock(() => Promise.resolve(['sheet.xlsx']));
  const landed = mock(() => Promise.resolve('1.1'));
  const ts = await send({
    source: 'post',
    to: 'x',
    title: 'Files',
    channel: 'C_TECH',
    thread: null,
    audience: 'owner',
    filesOnly: true,
    upload: ran,
    landed,
  });
  expect(ts).toBeNull();
  expect(ran).not.toHaveBeenCalled();
  expect(landed).not.toHaveBeenCalled();
  expect(recorded()).toMatchObject([{ ok: false }]);
});

test('an asker message that names nobody is refused outside the owner chat', async () => {
  const noone = {
    source: 'reminder',
    to: 'x',
    title: 'A line',
    channel: 'C_TECH',
    thread: '300.1',
    audience: 'asker',
  } as never;
  expect(await send(noone)).toBeNull();
  expect(recorded()[0]?.why).toContain('does not say who');
});

test('the same facts gate a note and a file on its own', async () => {
  expect(await note({ channel: 'C_TECH', thread: '300.1', audience: 'owner', line: 'for the owner' })).toBeNull();
  expect(recorded()).toMatchObject([{ ok: false, channel: 'C_TECH', title: 'for the owner' }]); // on the Sent list
  expect(recorded()[0]?.why).toStartWith('refused: ');
  COMP.db.delete(messages).run();
  expect(
    await note({ channel: 'C_TECH', thread: '300.1', audience: 'thread', line: 'for everyone here' }),
  ).toBeTruthy();
  const refused = await upload({ channel: 'C_TECH', thread: '300.1', audience: 'owner' }, ['/nowhere/a.txt']).catch(
    (error: unknown) => error,
  );
  expect(String(refused)).toContain('refused: it is for the owner alone');
  expect(bot.uploads).toEqual([]);
});

test('who is in a thread is known from what was heard, and from the chat app when it was not', async () => {
  expect(await chat.wroteIn('C_TECH', '300.9', ALEX)).toBe(false);
  chat.heard('C_TECH', '300.9', '300.9', ALEX);
  expect(await chat.wroteIn('C_TECH', '300.9', ALEX)).toBe(true);
  expect(await chat.wroteIn('C_TECH', '300.1', ALEX)).toBe(true); // the chat app lists Alex among the replies
  expect(await chat.wroteIn('C_TECH', '300.3', ALEX)).toBe(false);
});
