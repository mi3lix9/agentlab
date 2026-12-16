import { describe, expect, it } from 'bun:test';
import {
  accountProblem,
  ADAPTERS,
  adapter,
  appOfFile,
  appOfId,
  CHAT_APPS,
  isPersonId,
  qualify,
  rawId,
  sharable,
} from '#packages/core/src/chat-apps.ts';

describe('chat app registry', () => {
  it('lists every adapter once, in CHAT_APPS order', () => {
    expect(ADAPTERS.map((a) => a.id)).toEqual([...CHAT_APPS]);
  });

  it('reads legacy bare ids by their app rules', () => {
    expect(appOfId('U0ABC123')).toBe('slack');
    expect(appOfId('D0ABC123')).toBe('slack');
    expect(appOfId('U_OWNER')).toBe('slack');
    expect(appOfId('123456789')).toBe('telegram');
    expect(appOfId('-1001234567890')).toBe('telegram');
    expect(appOfId('guest_-1001234567890_m701')).toBe('telegram'); // a guest-mode conversation
    expect(isPersonId('guest_-100_m1')).toBe(false); // ...is a chat, not a person
    expect(isPersonId('work-slack/U0ABC123')).toBe(true); // a person on a channel a companion qualifies ids with
    expect(isPersonId('work-slack/not a person')).toBe(false);
    expect(appOfId('491701234567@s.whatsapp.net')).toBe('whatsapp');
    expect(appOfId('12345:7@s.whatsapp.net')).toBe('whatsapp'); // a device JID's colon is no app prefix
  });

  it('reads discord: ids, qualified and stripped only where the app is called', () => {
    expect(qualify('discord', '1093456789012345678')).toBe('discord:1093456789012345678');
    expect(appOfId('discord:1093456789012345678')).toBe('discord');
    expect(rawId('discord:1093456789012345678')).toBe('1093456789012345678');
    expect(appOfId('1093456789012345678')).toBe('telegram'); // a bare 19-digit id stays Telegram's
    expect(rawId('1093456789012345678')).toBe('1093456789012345678');
  });

  it('keeps legacy ids bare and owns no unknown shape', () => {
    expect(qualify('telegram', '42')).toBe('42');
    expect(rawId('42')).toBe('42');
    expect(appOfId('not an id!')).toBeNull();
    expect(appOfId('nope:123')).toBeNull();
  });

  it('checks a person id against its own app', () => {
    expect(isPersonId('U0ABC')).toBe(true);
    expect(isPersonId('-100123')).toBe(true);
    expect(isPersonId('491701234567@lid')).toBe(true);
    expect(isPersonId('x@example.com')).toBe(false);
    for (const old of ['U_OWNER', '-abc_1', '1234567890123456789012345', '491701234567@s.whatsapp.net'])
      expect(isPersonId(old)).toBe(true); // all that the settings rule's first regex took
    for (const bad of ['', '1234@lid', 'a b', 'U'.repeat(41)]) expect(isPersonId(bad)).toBe(false);
    expect(isPersonId('discord:1093456789012345678')).toBe(true);
    expect(isPersonId('discord:abc')).toBe(false);
    expect(isPersonId('discord:12')).toBe(false);
  });

  it('tells a file by the key only its app carries', () => {
    expect(appOfFile({ file_id: 'a' })).toBe('telegram');
    expect(appOfFile({ wa_id: 'a' })).toBe('whatsapp');
    expect(appOfFile({ discord_attachment: 'https://cdn.discordapp.com/a' })).toBe('discord');
    expect(appOfFile({ url_private: 'https://files.slack.com/x' })).toBe('slack');
  });

  it('refuses an unknown app', () => {
    expect(() => adapter('icq')).toThrow("'icq' is not a chat app");
  });
});

describe('how each app signs in', () => {
  it('Slack, Telegram and Discord as a bot of their own; WhatsApp as the owner', () => {
    expect(ADAPTERS.map((a) => [a.id, a.account])).toEqual([
      ['slack', 'bot'],
      ['telegram', 'bot'],
      ['whatsapp', 'self'],
      ['discord', 'bot'],
    ]);
    expect(CHAT_APPS.filter(sharable)).toEqual(['whatsapp']);
  });

  it('a bot channel holds at most one companion and no trigger words; a self one is not limited here', () => {
    const one = { companion: 'leafy', triggers: [] };
    expect(accountProblem('slack', [])).toBe('');
    expect(accountProblem('slack', [one])).toBe('');
    expect(accountProblem('slack', [one, { companion: 'sage', triggers: [] }])).toContain('holds one companion');
    expect(accountProblem('discord', [{ companion: 'leafy', triggers: ['/leafy'] }])).toContain('no trigger words');
    expect(
      accountProblem('whatsapp', [
        { ...one, triggers: ['/l'] },
        { companion: 'sage', triggers: ['/s'] },
      ]),
    ).toBe('');
  });
});
