// A channel secret checked with its app before it is stored, so a wrong or revoked token is caught while the person is
// still at hand: Slack's auth.test (bot and user tokens) and apps.connections.open (the app-level token), Telegram's
// getMe, Discord's users/@me. The answer says what the token is (workspace, bot), never the token.
import { adapter } from '@agentlab/core/chat-apps';
import { asScalarString as str } from '@agentlab/platform/utils/json';
import { errorText } from '@agentlab/platform/utils/text';

export interface Apis {
  slack: string;
  telegram: string;
  discord: string;
}

export const APIS: Apis = {
  slack: 'https://slack.com/api',
  telegram: 'https://api.telegram.org',
  discord: 'https://discord.com/api/v10',
};

export type Checked = { ok: true; said: string } | { ok: false; why: string };

const TIMEOUT_MS = 15_000;

// The value never appears in what we say, even where an error message quotes a URL that holds it.
function scrub(text: string, value: string): string {
  return value ? text.split(value).join('…') : text;
}

async function json(res: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await res.json();
    return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const SLACK_WHY: Record<string, string> = {
  invalid_auth: 'Slack does not know this token (wrong, or from another app)',
  not_authed: 'Slack got no token',
  token_revoked: 'this token was revoked (reinstall the app to get a new one)',
  token_expired: 'this token expired',
  account_inactive: 'the app or its user was deactivated',
  not_allowed_token_type: 'this is another kind of token than this key takes',
  missing_scope: 'the app lacks a scope this needs (reinstall it from its manifest)',
};

async function slack(apis: Apis, f: typeof fetch, method: string, value: string): Promise<Record<string, unknown>> {
  const res = await f(`${apis.slack}/${method}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${value}`, 'content-type': 'application/x-www-form-urlencoded' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return json(res);
}

function slackRefused(body: Record<string, unknown>): Checked {
  const code = str(body['error']) || 'unknown_error';
  return { ok: false, why: `Slack refused it (${code}): ${SLACK_WHY[code] ?? 'see api.slack.com for this error'}` };
}

const PREFIX: Record<string, [string, string]> = {
  'bot-token.txt': ['xoxb-', 'the Bot User OAuth Token (OAuth & Permissions)'],
  'user-token.txt': ['xoxp-', 'the User OAuth Token (OAuth & Permissions)'],
  'app-token.txt': ['xapp-', 'an app-level token with connections:write (Basic Information -> App-Level Tokens)'],
};

// One secret file's value -> what it is, or why it is refused. Files we can't check by calling the app are checked by
// form (an owner id, a URL); any other passes.
export async function check(key: string, value: string, apis = APIS, f: typeof fetch = fetch): Promise<Checked> {
  try {
    return await checkOnce(key, value, apis, f);
  } catch (error) {
    const said = scrub(errorText(error), value);
    return { ok: false, why: `could not reach the app to check it (${said}); nothing was set, try again` };
  }
}

async function checkOnce(key: string, value: string, apis: Apis, f: typeof fetch): Promise<Checked> {
  const prefix = PREFIX[key];
  if (prefix && !value.startsWith(prefix[0]))
    return { ok: false, why: `wrong kind of token: ${key} takes ${prefix[1]}, which starts with ${prefix[0]}` };
  switch (key) {
    case 'bot-token.txt':
    case 'user-token.txt': {
      const body = await slack(apis, f, 'auth.test', value);
      if (body['ok'] !== true) return slackRefused(body);
      const team = str(body['team']) || str(body['team_id']);
      const who = `${str(body['user'])} (${str(body['user_id'])})`;
      return {
        ok: true,
        said:
          key === 'bot-token.txt'
            ? `Slack bot ${who} in the ${team} workspace`
            : `Slack user ${who} in the ${team} workspace`,
      };
    }
    case 'app-token.txt': {
      const body = await slack(apis, f, 'apps.connections.open', value);
      if (body['ok'] !== true) return slackRefused(body);
      return { ok: true, said: 'a working Slack app-level token (Socket Mode connects with it)' };
    }
    case 'telegram-bot-token.txt': {
      if (!/^\d{5,}:[\w-]{30,}$/.test(value))
        return { ok: false, why: 'not a Telegram bot token: @BotFather gives one like 123456789:AAF...' };
      const res = await f(`${apis.telegram}/bot${value}/getMe`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      const body = await json(res);
      const bot = (body['result'] ?? {}) as Record<string, unknown>;
      if (body['ok'] !== true)
        return {
          ok: false,
          why:
            res.status === 401 || res.status === 404
              ? 'Telegram refused it (Unauthorized): the token is wrong or was revoked (@BotFather -> /token)'
              : `Telegram refused it (${res.status} ${scrub(str(body['description']), value)})`,
        };
      return {
        ok: true,
        said: `Telegram bot @${str(bot['username'])} (${str(bot['first_name'])}, id ${str(bot['id'])})`,
      };
    }
    case 'discord-bot-token.txt': {
      const res = await f(`${apis.discord}/users/@me`, {
        headers: { authorization: `Bot ${value}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const body = await json(res);
      if (!res.ok)
        return {
          ok: false,
          why:
            res.status === 401
              ? 'Discord refused it (401 Unauthorized): the token is wrong or was reset (Bot -> Reset Token)'
              : `Discord refused it (${res.status})`,
        };
      if (body['bot'] !== true)
        return { ok: false, why: 'this is a user token, not a bot token: take the Bot page token' };
      return { ok: true, said: `Discord bot ${str(body['username'])} (id ${str(body['id'])})` };
    }
    case 'owner.txt':
    case 'telegram-owner.txt':
    case 'discord-owner.txt': {
      const app = key === 'owner.txt' ? 'slack' : key.slice(0, key.indexOf('-'));
      if (!adapter(app).rawId.test(value)) return { ok: false, why: `not a ${adapter(app).name} user id` };
      return { ok: true, said: `the owner's ${adapter(app).name} id` };
    }
    case 'api-url.txt':
      return /^https:\/\/\S+$/.test(value)
        ? { ok: true, said: 'the Slack Web API address' }
        : { ok: false, why: 'not an https:// address' };
    default:
      return { ok: true, said: key };
  }
}
