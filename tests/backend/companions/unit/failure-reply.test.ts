// Work a message that called the companion started and that fails is told to the caller where they called; work nobody
// called it for only logs.
import { OWNER, bot, fresh, receive, setSettings, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { useSlack } from '#backend/src/features/channels/index.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import { later, settled, tasking as tasks, type Json } from '#backend/src/features/tasks/index.ts';
import { knowPeople } from '#tests/backend/support/companion/helpers-routing.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  await knowPeople();
});

afterEach(() => {
  mock.restore();
});

function said(from: number): string[] {
  return bot.messages.slice(from).map((m) => String(m['text']));
}

async function tag(channel: string, who: string, text: string, thread?: string): Promise<string[]> {
  const before = bot.messages.length;
  const ev: Json = {
    channel,
    ts: '300.2',
    user: who,
    text: `<@BCOMPANION> ${text}`,
    ...(thread ? { thread_ts: thread } : {}),
  };
  await receive((m) => routing.route(m), ev, true);
  return said(before);
}

test('a task that throws is told to the owner in the thread they tagged it in, with the first line of why', async () => {
  spyOn(tasks, 'start').mockRejectedValue(
    new Error("ENOENT: copyfile '/spool/a/b/image.png' -> '/x/y.png'\n  at stack"),
  );
  const before = bot.messages.length;
  const out = await tag('C_TECH', OWNER, 'do this', '300.1');
  expect(out).toHaveLength(1);
  expect(out[0]).toBe("I couldn't start this: ENOENT: copyfile 'image.png' -> 'y.png'");
  expect(bot.messages.slice(before)[0]?.['thread_ts']).toBe('300.1');
});

test('a long reason is shortened to one line', async () => {
  spyOn(tasks, 'start').mockRejectedValue(new Error(`boom ${'x'.repeat(400)}`));
  const out = await tag('C_TECH', OWNER, 'do this', '300.1');
  expect(out).toHaveLength(1);
  expect(out[0]?.length).toBeLessThan(200);
  expect(out[0]?.endsWith('…')).toBe(true);
});

test('a colleague with access is only told it was on my side, never why', async () => {
  setSettings({ access: ['U_ALEX'] });
  spyOn(tasks, 'start').mockRejectedValue(new Error('secret detail at /srv/private/key.pem'));
  const out = await tag('C_TECH', 'U_ALEX', 'do this', '300.1');
  expect(out).toHaveLength(1);
  expect(out[0]).toContain('went wrong on my side');
  expect(out[0]).not.toContain('secret');
  expect(out[0]).not.toContain('key.pem');
});

test('a notice that cannot be posted is logged and never tried again', async () => {
  spyOn(tasks, 'start').mockRejectedValue(new Error('boom'));
  const post = spyOn(bot.chat, 'postMessage').mockRejectedValue(new Error('slack is down'));
  await tag('C_TECH', OWNER, 'do this', '300.1');
  expect(post.mock.calls.length).toBeLessThanOrEqual(3); // the send layer's own tries, not a loop of notices
});

test('a background job nobody called the companion for posts nothing when it fails', async () => {
  const before = bot.messages.length;
  later('a job', () => Promise.reject(new Error('boom')));
  await settled();
  expect(said(before)).toEqual([]);
});
