import { describe, expect, test } from 'bun:test';
import { T3_TOKENS } from '@agentlab/core/embed-rules';
import {
  embedUrl,
  externalUrl,
  frameWaitMs,
  goMessage,
  hubPathFromRoute,
  missText,
  NAV_URL,
  THREAD_URL,
  needsCount,
  normalizeHubPath,
  parseConfig,
  parseHubMessage,
  parseThreadLinks,
  pollDelay,
  PLACES,
  REACH_START,
  reachAfter,
  pickEnvironment,
  placeOfPath,
  routeFromHubPath,
  THEME_SOURCES,
  themeMessage,
  themeTokens,
  type ThemeSource,
} from '#t3-frontend/overlay/apps/web/src/agentlab/bridge.logic.ts';

const HUB = 'https://hub.example.test';

describe('config', () => {
  test('keeps the hub origin and the version', () => {
    expect(parseConfig({ hub: 'https://hub.example.test/some/path', version: '1.2.3' })).toEqual({
      hub: HUB,
      version: '1.2.3',
    });
  });

  test('refuses a missing file, a missing hub and a hub that is not http(s)', () => {
    expect(parseConfig(null)).toBeNull();
    expect(parseConfig({})).toBeNull();
    expect(parseConfig({ hub: 42 })).toBeNull();
    expect(parseConfig({ hub: 'not a url' })).toBeNull();
    expect(parseConfig({ hub: 'data:text/html,hello' })).toBeNull();
  });
});

describe('hub paths', () => {
  test('only a path on the hub passes', () => {
    expect(normalizeHubPath('/docket/KEY-1')).toBe('/docket/KEY-1');
    expect(normalizeHubPath('/')).toBe('/');
    expect(normalizeHubPath('//evil.test')).toBeNull();
    expect(normalizeHubPath('https://evil.test/')).toBeNull();
    expect(normalizeHubPath('docket')).toBeNull();
    expect(normalizeHubPath('/a\\b')).toBeNull();
    expect(normalizeHubPath('/a#frag')).toBeNull();
    expect(normalizeHubPath('/a\nb')).toBeNull();
    expect(normalizeHubPath(7)).toBeNull();
  });

  test('the embed flag is the frame URL’s, not the path’s', () => {
    expect(normalizeHubPath('/docket?embed=t3&view=board')).toBe('/docket?view=board');
    expect(embedUrl(HUB, '/docket?view=board')).toBe(`${HUB}/docket?view=board&embed=t3`);
    expect(embedUrl(HUB, '/')).toBe(`${HUB}/?embed=t3`);
    expect(embedUrl(HUB, '//evil.test')).toBe(`${HUB}/?embed=t3`);
  });

  test('a hub path and a T3 route map to each other', () => {
    expect(routeFromHubPath('/')).toEqual({ splat: '', q: undefined });
    expect(routeFromHubPath('/docket/KEY-1?view=board')).toEqual({ splat: 'docket/KEY-1', q: 'view=board' });
    expect(hubPathFromRoute('', undefined)).toBe('/');
    expect(hubPathFromRoute(undefined, undefined)).toBe('/');
    expect(hubPathFromRoute('docket/KEY-1', 'view=board')).toBe('/docket/KEY-1?view=board');
    for (const path of ['/', '/agents/a%2Fb', '/companions/x/channels/slack?tab=1']) {
      const route = routeFromHubPath(path);
      expect(hubPathFromRoute(route.splat, route.q)).toBe(path);
    }
  });

  test('a route that names another origin stays on the hub', () => {
    expect(hubPathFromRoute('/evil.test', undefined)).toBe('/evil.test');
  });

  test('the sidebar place of a path', () => {
    expect(placeOfPath('/')).toBe('needs');
    expect(placeOfPath('/docket/KEY-1')).toBe('docket');
    expect(placeOfPath('/agents/netzero/accounts')).toBe('agents');
    expect(placeOfPath('/companions/leafy')).toBe('companions');
    expect(placeOfPath('/channels/1')).toBe('companions');
    expect(placeOfPath('/people')).toBe('companions');
    expect(placeOfPath('/storage')).toBe('system');
    expect(placeOfPath('/unknown')).toBeNull();
  });
});

describe('messages from the hub', () => {
  const from = (data: unknown, origin = HUB) => parseHubMessage(data, origin, HUB);

  test('only the hub’s origin is heard', () => {
    expect(from({ source: 'agentlab', type: 'ready' })).toEqual({ type: 'ready' });
    expect(from({ source: 'agentlab', type: 'ready' }, 'https://evil.test')).toBeNull();
    expect(from({ source: 'agentlab', type: 'ready' }, 'null')).toBeNull();
  });

  test('a message of another source, type or shape is dropped', () => {
    expect(from({ source: 'other', type: 'ready' })).toBeNull();
    expect(from({ type: 'ready' })).toBeNull();
    expect(from({ source: 'agentlab', type: 'unknown' })).toBeNull();
    expect(from('ready')).toBeNull();
    expect(from(null)).toBeNull();
  });

  test('navigate carries a hub path', () => {
    expect(from({ source: 'agentlab', type: 'navigate', path: '/docket?embed=t3' })).toEqual({
      type: 'navigate',
      path: '/docket',
    });
    expect(from({ source: 'agentlab', type: 'navigate', path: 'https://evil.test' })).toBeNull();
  });

  test('open-thread needs a thread id', () => {
    expect(from({ source: 'agentlab', type: 'open-thread', threadId: 'abc-123', environmentId: 'env_1' })).toEqual({
      type: 'open-thread',
      threadId: 'abc-123',
      environmentId: 'env_1',
      t3Url: undefined,
    });
    expect(from({ source: 'agentlab', type: 'open-thread', threadId: 'a/b' })).toBeNull();
    expect(from({ source: 'agentlab', type: 'open-thread' })).toBeNull();
  });

  test('title and badge are bounded', () => {
    expect(from({ source: 'agentlab', type: 'title', title: '  Docket  ' })).toEqual({
      type: 'title',
      title: 'Docket',
    });
    expect(from({ source: 'agentlab', type: 'title', title: '' })).toBeNull();
    expect(from({ source: 'agentlab', type: 'title', title: '/docket' })).toBeNull();
    expect(from({ source: 'agentlab', type: 'title', title: 'x'.repeat(201) })).toBeNull();
    expect(from({ source: 'agentlab', type: 'badge', count: 3 })).toEqual({ type: 'badge', count: 3 });
    expect(from({ source: 'agentlab', type: 'badge', count: -1 })).toBeNull();
    expect(from({ source: 'agentlab', type: 'badge', count: 1.5 })).toBeNull();
    expect(from({ source: 'agentlab', type: 'badge', count: '3' })).toBeNull();
  });
});

describe('messages to the hub', () => {
  test('theme and go', () => {
    expect(themeMessage('dark')).toEqual({ source: 't3', type: 'theme', scheme: 'dark', tokens: {} });
    expect(themeMessage('light', { background: 'rgb(255, 255, 255)' })).toEqual({
      source: 't3',
      type: 'theme',
      scheme: 'light',
      tokens: { background: 'rgb(255, 255, 255)' },
    });
    expect(goMessage('/docket')).toEqual({ source: 't3', type: 'go', path: '/docket' });
  });
});

describe('T3’s look as the hub is told it', () => {
  const read = (values: Record<string, string>) => (source: ThemeSource) => values[source.from] ?? '';
  const FONTS = { sans: '"Inter Variable", sans-serif', mono: 'Menlo, monospace' };

  test('every token the hub knows has a source in T3, but the fonts and the scale', () => {
    expect(THEME_SOURCES.map((s) => s.token).sort()).toEqual(
      [...T3_TOKENS].filter((t) => t !== 'fontSans' && t !== 'fontMono' && t !== 'scale').sort(),
    );
    expect(new Set(THEME_SOURCES.map((s) => s.from)).size).toBe(THEME_SOURCES.length);
  });

  test('the values come as the browser resolved them, by the hub’s names', () => {
    const tokens = themeTokens(
      read({
        '--background': ' rgb(252, 252, 252) ',
        '--contrast-border': 'color(srgb 0.89 0.89 0.9)',
        '--radius': '8px',
        '--workspace-topbar-height': '52px',
      }),
      FONTS,
      16,
    );
    expect(tokens).toMatchObject({
      background: 'rgb(252, 252, 252)',
      border: 'color(srgb 0.89 0.89 0.9)',
      radius: '8px',
      topbar: '52px',
      fontSans: FONTS.sans,
      fontMono: FONTS.mono,
      scale: '1',
    });
  });

  test('a value T3 did not resolve is left out, so the hub keeps its own', () => {
    const tokens = themeTokens(read({ '--radius': '0.5rem', '--workspace-gutter': 'calc(1px + 2px)' }), FONTS, 16);
    expect(tokens.radius).toBeUndefined();
    expect(tokens.gutter).toBeUndefined();
    expect(tokens.background).toBeUndefined();
    expect(themeTokens(read({}), { sans: ' ', mono: '' }, Number.NaN)).toEqual({});
  });

  test('the interface font size is the scale', () => {
    expect(themeTokens(read({}), FONTS, 18).scale).toBe('1.125');
    expect(themeTokens(read({}), FONTS, 13).scale).toBe('0.813');
  });
});

describe('an address the hub asks T3 to open', () => {
  test('is http or https and nothing else', () => {
    expect(externalUrl('https://github.com/o/r/pull/1')).toBe('https://github.com/o/r/pull/1');
    expect(externalUrl('http://127.0.0.1:7181/')).toBe('http://127.0.0.1:7181/');
    for (const bad of [
      // oxlint-disable-next-line eslint/no-script-url -- the url the check must refuse
      'javascript:alert(1)',
      'file:///etc/passwd',
      't3code://app',
      'data:text/html,x',
      '/docket',
      '',
      4,
    ]) {
      expect([bad, externalUrl(bad)]).toEqual([bad, null]);
    }
    expect(externalUrl(`https://x.test/${'a'.repeat(2100)}`)).toBeNull();
  });

  test('open-url and shown come through the hub’s origin only', () => {
    const from = (data: unknown, origin = HUB) => parseHubMessage(data, origin, HUB);
    expect(from({ source: 'agentlab', type: 'open-url', url: 'https://github.com/o/r' })).toEqual({
      type: 'open-url',
      url: 'https://github.com/o/r',
    });
    expect(from({ source: 'agentlab', type: 'open-url', url: 'file:///etc/passwd' })).toBeNull();
    expect(
      from({ source: 'agentlab', type: 'open-url', url: 'https://github.com/o/r' }, 'https://evil.test'),
    ).toBeNull();
    expect(from({ source: 'agentlab', type: 'shown' })).toEqual({ type: 'shown' });
  });
});

describe('the environment of a thread', () => {
  const envs = [
    { environmentId: 'local', displayUrl: null },
    { environmentId: 'agent-a', displayUrl: 'https://agent-a.example.test/' },
    { environmentId: 'agent-b', displayUrl: 'agent-b.example.test:8443' },
  ];

  test('the one the hub names', () => {
    expect(pickEnvironment(envs, { environmentId: 'agent-b' }, 'local')).toBe('agent-b');
  });

  test('else the one at the agent’s T3 URL', () => {
    expect(pickEnvironment(envs, { t3Url: 'https://agent-a.example.test/some/page' }, 'local')).toBe('agent-a');
    expect(pickEnvironment(envs, { t3Url: 'https://agent-b.example.test:8443' }, 'local')).toBe('agent-b');
  });

  test('else the primary one, else the first', () => {
    expect(pickEnvironment(envs, { environmentId: 'gone' }, 'agent-a')).toBe('agent-a');
    expect(pickEnvironment(envs, {}, null)).toBe('local');
    expect(pickEnvironment([], {}, null)).toBeNull();
  });
});

describe('the hub’s answers', () => {
  test('the Needs-you count', () => {
    expect(needsCount({ attention: 4, agents: [] })).toBe(4);
    expect(needsCount({ attention: 0 })).toBe(0);
    expect(needsCount({ attention: 'x' })).toBeNull();
    expect(needsCount({ attention: -2 })).toBeNull();
    expect(needsCount(null)).toBeNull();
  });

  test('the pages a thread belongs to', () => {
    expect(
      parseThreadLinks({
        docket: { key: 'NZ-7', title: 'Fix it', path: '/docket/NZ-7' },
        task: { title: 'Weekly report', path: '/companions/leafy' },
      }),
    ).toEqual([
      { kind: 'docket', label: 'Docket NZ-7', title: 'Fix it', path: '/docket/NZ-7' },
      { kind: 'task', label: 'Companion task', title: 'Weekly report', path: '/companions/leafy' },
    ]);
    expect(parseThreadLinks({ task: { title: 'x', path: 'https://evil.test' } })).toEqual([]);
    expect(parseThreadLinks({})).toEqual([]);
    expect(parseThreadLinks(null)).toEqual([]);
  });
});

describe('the sidebar places', () => {
  test('People is not one: the hub reaches it from Companions', () => {
    expect(PLACES.map((p) => p.key)).toEqual(['needs', 'docket', 'agents', 'companions', 'system']);
  });
});

describe('is the hub reachable', () => {
  const miss = (reach: typeof REACH_START, at: number) => reachAfter(reach, false, at);

  test('one miss does not flip it, before or after an answer', () => {
    expect(miss(REACH_START, 0).reachable).toBeNull();
    const up = reachAfter(REACH_START, true, 0);
    expect(miss(up, 60_000)).toEqual({ reachable: true, misses: 1, since: 60_000 });
  });

  test('three misses are not enough inside the window', () => {
    let reach = reachAfter(REACH_START, true, 0);
    for (const at of [1_000, 6_000, 11_000]) reach = miss(reach, at);
    expect(reach.misses).toBe(3);
    expect(reach.reachable).toBe(true);
  });

  test('a run of misses over the window flips it', () => {
    let reach = reachAfter(REACH_START, true, 0);
    for (const at of [1_000, 11_000, 21_000]) reach = miss(reach, at);
    expect(reach.reachable).toBe(false);
  });

  test('an answer clears it and the count', () => {
    let reach = reachAfter(REACH_START, true, 0);
    for (const at of [1_000, 11_000, 21_000, 36_000]) reach = miss(reach, at);
    expect(reach.reachable).toBe(false);
    reach = reachAfter(reach, true, 40_000);
    expect(reach).toEqual({ reachable: true, misses: 0, since: null });
    expect(miss(reach, 50_000).reachable).toBe(true);
  });

  test('a hub that never answered stays unknown until a run of misses', () => {
    let reach = miss(REACH_START, 0);
    expect(reach.reachable).toBeNull();
    reach = miss(miss(reach, 10_000), 25_000);
    expect(reach.reachable).toBe(false);
  });

  test('a missing hub is asked again soon, an answering one in a minute', () => {
    const up = reachAfter(REACH_START, true, 0);
    expect(pollDelay(up)).toBe(60_000);
    expect(pollDelay(miss(up, 1))).toBe(5_000);
    let down = up;
    for (const at of [1_000, 11_000, 21_000]) down = miss(down, at);
    expect(pollDelay(down)).toBe(15_000);
  });

  test('the frame gets longer when the hub answers the polls', () => {
    expect(frameWaitMs(true)).toBeGreaterThan(frameWaitMs(null));
    expect(frameWaitMs(false)).toBe(frameWaitMs(null));
  });
});

describe('why the hub is not reachable', () => {
  test('the overlay asks its own origin’s frontend server, never the hub across origins', () => {
    expect([NAV_URL, THREAD_URL]).toEqual(['/agentlab/nav', '/agentlab/thread']);
  });

  test('a miss is said plainly, by its kind', () => {
    expect(missText({ kind: 'timeout' })).toContain('Timed out');
    expect(missText({ kind: 'network' })).toContain('Network error');
    expect(missText({ kind: 'shape' })).toContain('unexpected');
    expect(missText({ kind: 'status', status: 403 })).toBe('HTTP 403');
    expect(missText({ kind: 'status', status: 502 })).toContain('could not reach the hub');
    expect(missText({ kind: 'status', status: 504 })).toContain('did not answer');
  });
});
