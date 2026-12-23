import { describe, expect, test } from 'bun:test';
import { agentEnv } from '#backend/src/core/utils/agent-env.ts';
import { publicUrl } from '#backend/src/features/agent-settings/utils/public-url.ts';

const cluster = agentEnv({
  HOME: '/home/agent',
  AGENTLAB_DOMAIN: 'agents.example.com',
  AGENTLAB_HUB_URL: 'https://agents-hub.example.com',
});

describe('where people reach the tools', () => {
  test.each([
    ['t3', 'https://agents.example.com'],
    ['accounts', 'https://agents.example.com/_agentlab/accounts'],
    ['browser', 'https://agents.example.com/_agentlab/browser'],
    ['terminal', 'https://agents.example.com/_agentlab/terminal'],
    ['hub', 'https://agents-hub.example.com'],
  ] as const)('%s lives under a path of the one domain', (app, url) => {
    expect(publicUrl(cluster, app, 'ignored.example.org')).toBe(url);
  });

  test('without the env, the opened host stands in', () => {
    const bare = agentEnv({ HOME: '/home/agent' });
    expect(publicUrl(bare, 'browser', 'localhost:8088', 'http')).toBe('http://localhost:8088/_agentlab/browser');
    expect(publicUrl(bare, 'hub', 'localhost')).toBe('');
    expect(publicUrl(bare, 't3')).toBe('');
  });

  test('published tools use the opened host and their port', () => {
    const env = { ...cluster, published: 't3=7101,accounts=7102,browser=7103,terminal=7104', publishedHub: '7190' };
    expect(publicUrl(env, 'hub', 'HomeBox:7102')).toBe('http://homebox:7190');
    expect(publicUrl(env, 'browser', 'homebox:7102')).toBe('http://homebox:7103');
    expect(publicUrl(env, 'terminal', 'homebox')).toBe('http://homebox:7104/_agentlab/terminal');
    expect(publicUrl(env, 'hub', '[::1]:7102')).toBe('https://agents-hub.example.com');
    expect(publicUrl({ ...env, publishedHub: '' }, 'hub', 'homebox:7102')).toBe('https://agents-hub.example.com');
  });
});
