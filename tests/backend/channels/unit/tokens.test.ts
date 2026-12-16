// A channel secret is checked with its app before it is stored: Slack, Telegram and Discord as fakes on port 0. The
// answer says what the token is, a bad one says which kind of problem, and the value never shows in either.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { check, type Apis } from '#backend/src/features/channels/utils/tokens.ts';

const SLACK_BOT = 'xoxb-1-good';
const SLACK_APP = 'xapp-1-good';
const TELEGRAM = `123456789:${'A'.repeat(35)}`;
const DISCORD = 'discord.good.token';

// The three apps' APIs as far as the checks call them.
function fakeApps(): { server: ReturnType<typeof Bun.serve>; apis: Apis } {
  const server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const url = new URL(req.url);
      const auth = req.headers.get('authorization') ?? '';
      if (url.pathname === '/slack/auth.test') {
        if (auth === `Bearer ${SLACK_BOT}`)
          return Response.json({ ok: true, team: 'Example', user: 'leafy', user_id: 'U0BOT', bot_id: 'B0' });
        if (auth === 'Bearer xoxp-1-good')
          return Response.json({ ok: true, team: 'Example', user: 'sam', user_id: 'U0ME' });
        return Response.json({ ok: false, error: auth.includes('revoked') ? 'token_revoked' : 'invalid_auth' });
      }
      if (url.pathname === '/slack/apps.connections.open') {
        if (auth === `Bearer ${SLACK_APP}`) return Response.json({ ok: true, url: 'wss://example.com/link?ticket=1' });
        return Response.json({ ok: false, error: 'invalid_auth' });
      }
      if (url.pathname.startsWith('/telegram/bot')) {
        if (url.pathname === `/telegram/bot${TELEGRAM}/getMe`)
          return Response.json({ ok: true, result: { id: 42, username: 'leafy_bot', first_name: 'Leafy' } });
        return Response.json({ ok: false, error_code: 401, description: 'Unauthorized' }, { status: 401 });
      }
      if (url.pathname === '/discord/users/@me') {
        if (auth === `Bot ${DISCORD}`) return Response.json({ id: '1234567890123456', username: 'Leafy', bot: true });
        return Response.json({ message: '401: Unauthorized' }, { status: 401 });
      }
      return new Response('', { status: 404 });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  return { server, apis: { slack: `${base}/slack`, telegram: `${base}/telegram`, discord: `${base}/discord` } };
}

let fake: ReturnType<typeof fakeApps>;
beforeAll(() => {
  fake = fakeApps();
});
afterAll(async () => {
  await fake.server.stop(true);
});

const said = async (key: string, value: string): Promise<string> => {
  const out = await check(key, value, fake.apis);
  const text = out.ok ? `ok: ${out.said}` : `refused: ${out.why}`;
  expect(text).not.toContain(value);
  return text;
};

test('good tokens say what they are, never the value', async () => {
  expect(await said('bot-token.txt', SLACK_BOT)).toBe('ok: Slack bot leafy (U0BOT) in the Example workspace');
  expect(await said('user-token.txt', 'xoxp-1-good')).toBe('ok: Slack user sam (U0ME) in the Example workspace');
  expect(await said('app-token.txt', SLACK_APP)).toContain('ok: a working Slack app-level token');
  expect(await said('telegram-bot-token.txt', TELEGRAM)).toBe('ok: Telegram bot @leafy_bot (Leafy, id 42)');
  expect(await said('discord-bot-token.txt', DISCORD)).toBe('ok: Discord bot Leafy (id 1234567890123456)');
  expect(await said('owner.txt', 'U0OWNER')).toBe("ok: the owner's Slack id");
  expect(await said('discord-owner.txt', '123456789012345678')).toBe("ok: the owner's Discord id");
});

test('a bad token says which kind of problem', async () => {
  expect(await said('bot-token.txt', SLACK_APP)).toContain('wrong kind of token: bot-token.txt takes the Bot User');
  expect(await said('app-token.txt', SLACK_BOT)).toContain('starts with xapp-');
  expect(await said('bot-token.txt', 'xoxb-revoked')).toContain('Slack refused it (token_revoked)');
  expect(await said('bot-token.txt', 'xoxb-other')).toContain('Slack refused it (invalid_auth)');
  expect(await said('app-token.txt', 'xapp-other')).toContain('Slack refused it (invalid_auth)');
  expect(await said('telegram-bot-token.txt', 'nope')).toContain('not a Telegram bot token');
  expect(await said('telegram-bot-token.txt', `987654321:${'B'.repeat(35)}`)).toContain(
    'Telegram refused it (Unauthorized)',
  );
  expect(await said('discord-bot-token.txt', 'discord.bad.token')).toContain('Discord refused it (401 Unauthorized)');
  expect(await said('telegram-owner.txt', 'me')).toBe('refused: not a Telegram user id');
});

test("an app that can't be reached refuses without the value, even in a URL it quotes", async () => {
  const freed = Bun.serve({ port: 0, fetch: () => new Response('') });
  const down = `http://127.0.0.1:${freed.port}`;
  await freed.stop(true);
  const out = await check('telegram-bot-token.txt', TELEGRAM, { slack: down, telegram: down, discord: down });
  expect(out.ok).toBe(false);
  expect(JSON.stringify(out)).not.toContain(TELEGRAM);
  expect(JSON.stringify(out)).toContain('could not reach the app');
});
