import { fresh, setSettings } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import { config } from '#tests/backend/support/companion/env.ts';
import { missingScopes, wantedScopes } from '@agentlab/platform/chat/slack/transport';

const { autoRetry, feature, mode, publishChannel } = config;

beforeEach(fresh);

test('defaults', () => {
  expect(mode()).toBe('tag');
  expect(autoRetry()).toBe(true);
  expect(publishChannel()).toBe('C_UPDATES');
});

test('a change on the page is picked up without a restart', () => {
  setSettings({ mode: 'team', auto_retry: false, publish_channel: 'C123' });
  expect([mode(), autoRetry(), publishChannel()]).toEqual(['team', false, 'C123']);
});

test('an invalid choice falls back to the default', () => {
  setSettings({ mode: 'bogus' });
  expect(mode()).toBe('tag');
});

test('an empty channel is no channel', () => {
  setSettings({ publish_channel: '  ' });
  expect(publishChannel()).toBe('');
});

test('scopes the manifest asks for but slack did not grant are named', () => {
  const bot = wantedScopes('bot');
  expect(bot).toContain('im:read');
  expect(bot).toContain('chat:write');
  expect(wantedScopes('user')).toContain('channels:read');
  expect(missingScopes(bot.filter((s) => s !== 'im:read').join(','), 'bot')).toEqual(['im:read']);
  expect(missingScopes(`${bot.join(',')},links:read`, 'bot')).toEqual([]);
  expect(missingScopes(null, 'bot')).toEqual([]); // unknown: no headers
});

test("the group-behaviour features are off by default and are the owner's to turn on, per app", () => {
  for (const key of ['group_topics', 'native', 'group_direct', 'group_access', 'route_by_name']) {
    expect(feature('telegram', key)).toBe(false);
  }
  expect(feature('telegram', 'auto_settle')).toBe(true); // a finished task chat leaves the active list unless turned off
  expect(feature('telegram', 'team_groups')).toBe('');
  expect(feature('telegram', 'guest_files_chat')).toBe('');
});
