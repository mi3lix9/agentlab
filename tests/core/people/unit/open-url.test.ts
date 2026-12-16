// The address that opens a person in their own app. Every person here is made up.
import { describe, expect, test } from 'bun:test';
import { openUrl } from '#packages/core/src/people-open.ts';

const who = (more: Partial<{ id: string; handle: string; phone: string }> = {}) => ({
  id: 'U123ABC',
  handle: '',
  phone: '',
  ...more,
});

describe('openUrl', () => {
  test('Slack: the profile in the workspace, whether or not its address ends with a slash', () => {
    expect(openUrl('slack', who(), 'https://acme.slack.com/')).toBe('https://acme.slack.com/team/U123ABC');
    expect(openUrl('slack', who(), 'https://acme.slack.com')).toBe('https://acme.slack.com/team/U123ABC');
  });

  test('Slack: no workspace address yet, or an id that is not a user, gives none', () => {
    expect(openUrl('slack', who(), '')).toBe('');
    expect(openUrl('slack', who(), 'Acme')).toBe('');
    expect(openUrl('slack', who(), 'http://acme.slack.com/')).toBe('');
    expect(openUrl('slack', who({ id: 'a/b' }), 'https://acme.slack.com/')).toBe('');
  });

  test('WhatsApp: the number of the JID, else of the phone; a hidden (@lid) one with no phone gives none', () => {
    expect(openUrl('whatsapp', who({ id: '491700000001@s.whatsapp.net' }), '')).toBe('https://wa.me/491700000001');
    expect(openUrl('whatsapp', who({ id: '99887766554433@lid', phone: '+49 170 0000002' }), '')).toBe(
      'https://wa.me/491700000002',
    );
    expect(openUrl('whatsapp', who({ id: '99887766554433@lid' }), '')).toBe('');
  });

  test('Telegram: the @handle, none without one', () => {
    expect(openUrl('telegram', who({ id: '77', handle: 'lena_park' }), '')).toBe('https://t.me/lena_park');
    expect(openUrl('telegram', who({ id: '77', handle: '@lena_park' }), '')).toBe('https://t.me/lena_park');
    expect(openUrl('telegram', who({ id: '77' }), '')).toBe('');
    expect(openUrl('telegram', who({ id: '77', handle: 'no way/../x' }), '')).toBe('');
  });

  test('Discord: the profile by id, with or without its prefix', () => {
    expect(openUrl('discord', who({ id: 'discord:123456789012345678' }), '')).toBe(
      'https://discord.com/users/123456789012345678',
    );
    expect(openUrl('discord', who({ id: '123456789012345678' }), '')).toBe(
      'https://discord.com/users/123456789012345678',
    );
    expect(openUrl('discord', who({ id: 'discord:abc' }), '')).toBe('');
  });

  test('another app gives none', () => {
    expect(openUrl('signal', who(), 'https://acme.slack.com/')).toBe('');
  });
});
