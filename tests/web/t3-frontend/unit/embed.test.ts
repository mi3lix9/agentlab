import { setEmbedTokens } from '@agentlab/ui/embed';
import { embedded, openOutside, tellParent } from '@/shared/api/embed';
import { go, openT3 } from '@/shared/api/t3';
import { asksEmbed, EMBED_KEY, externalHref, fromParent, shownPath } from '@/shared/utils/embed';

const APP = 't3code://app';

describe('which messages the hub takes from its frame', () => {
  it('a theme or a page, from the desktop’s origin only', () => {
    expect(fromParent(APP, { source: 't3', type: 'theme', scheme: 'dark' })).toEqual({
      source: 't3',
      type: 'theme',
      scheme: 'dark',
      tokens: {},
    });
    expect(fromParent(APP, { source: 't3', type: 'go', path: '/docket/ENG-7?x=1' })).toEqual({
      source: 't3',
      type: 'go',
      path: '/docket/ENG-7?x=1',
    });
    for (const origin of ['https://evil.example', 't3code://other', 'null', '']) {
      expect([origin, fromParent(origin, { source: 't3', type: 'go', path: '/docket' })]).toEqual([origin, null]);
    }
  });

  it('nothing that is not one of the two, and no address that leaves this hub', () => {
    const bad: unknown[] = [
      null,
      'go',
      {},
      { source: 'other', type: 'go', path: '/docket' },
      { source: 't3', type: 'theme', scheme: 'sepia' },
      { source: 't3', type: 'go', path: 'https://evil.example' },
      { source: 't3', type: 'go', path: '//evil.example/x' },
      { source: 't3', type: 'go', path: String.raw`/\evil.example` },
      { source: 't3', type: 'go', path: 4 },
      { source: 't3', type: 'open', path: '/docket' },
    ];
    for (const message of bad) expect([message, fromParent(APP, message)]).toEqual([message, null]);
  });
});

describe('the look the frame sends with its theme', () => {
  const theme = (tokens: unknown) => fromParent(APP, { source: 't3', type: 'theme', scheme: 'light', tokens });

  it('keeps T3’s tokens by name: colours, px lengths, fonts and the scale', () => {
    const tokens = {
      background: 'oklch(0.992 0 0)',
      foreground: 'color(srgb 0.1 0.1 0.12 / 0.9)',
      border: 'rgb(228, 228, 231)',
      primary: '#2563eb',
      radius: '8px',
      topbar: '52px',
      fontSans: '-apple-system, "Inter Variable", sans-serif',
      scale: '1.125',
    };
    expect(theme(tokens)).toEqual({ source: 't3', type: 'theme', scheme: 'light', tokens });
  });

  it('drops a token that is not one of ours, or whose value is not what it says', () => {
    const kept = theme({
      background: 'url(https://evil.example/x)',
      foreground: 'red; background: blue',
      card: 'var(--x)',
      radius: '8rem',
      topbar: 'calc(1px + 2px)',
      fontSans: 'a { b: c }',
      fontMono: 'Menlo, monospace',
      scale: '9',
      unknown: '#fff',
      border: 4,
    });
    expect(kept).toEqual({ source: 't3', type: 'theme', scheme: 'light', tokens: { fontMono: 'Menlo, monospace' } });
    expect(theme('not an object')).toEqual({ source: 't3', type: 'theme', scheme: 'light', tokens: {} });
    expect(theme(null)).toEqual({ source: 't3', type: 'theme', scheme: 'light', tokens: {} });
  });

  it('is set as --t3-<name> on the page, and a token the frame stops sending goes back to the default', () => {
    setEmbedTokens({ background: 'rgb(1, 2, 3)', radius: '6px' });
    const root = document.documentElement.style;
    expect([root.getPropertyValue('--t3-background'), root.getPropertyValue('--t3-radius')]).toEqual([
      'rgb(1, 2, 3)',
      '6px',
    ]);
    setEmbedTokens({ radius: '8px' });
    expect([root.getPropertyValue('--t3-background'), root.getPropertyValue('--t3-radius')]).toEqual(['', '8px']);
    setEmbedTokens({});
    expect(root.getPropertyValue('--t3-radius')).toBe('');
  });
});

describe('a link out of the hub', () => {
  it('is an address the frame may open: http(s) only, whatever it is relative to', () => {
    expect(externalHref('https://github.com/o/r', 'https://hub.test/x')).toBe('https://github.com/o/r');
    expect(externalHref('/docket', 'https://hub.test/x')).toBe('https://hub.test/docket');
    // oxlint-disable-next-line eslint/no-script-url -- the url the check must refuse
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 't3code://app', 'data:text/html,x']) {
      expect([bad, externalHref(bad, 'https://hub.test/')]).toEqual([bad, null]);
    }
  });
});

describe('the address told to the frame', () => {
  it('is the page’s own, without the embed marker', () => {
    expect(shownPath('/docket/ENG-7', '?embed=t3', '')).toBe('/docket/ENG-7');
    expect(shownPath('/docket', '?embed=t3&show=failed', '#top')).toBe('/docket?show=failed#top');
    expect(shownPath('/', '', '')).toBe('/');
  });

  it('asks for embed mode only with ?embed=t3', () => {
    expect([asksEmbed('?embed=t3'), asksEmbed('?x=1&embed=t3'), asksEmbed('?embed=other'), asksEmbed('')]).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});

function framedBy(posted: unknown[]): void {
  Object.defineProperty(window, 'parent', {
    configurable: true,
    value: { postMessage: (message: unknown, target: string) => posted.push([message, target]) },
  });
}

const OWN_PARENT = Object.getOwnPropertyDescriptor(window, 'parent');

afterEach(() => {
  if (OWN_PARENT) Object.defineProperty(window, 'parent', OWN_PARENT); // the window's own again
  sessionStorage.removeItem(EMBED_KEY);
  window.history.replaceState(null, '', '/');
});

describe('embed mode', () => {
  it('starts with ?embed=t3 and stays while this tab navigates', () => {
    expect(embedded()).toBe(false);
    window.history.replaceState(null, '', '/docket?embed=t3');
    expect(embedded()).toBe(true);
    window.history.replaceState(null, '', '/system');
    expect(embedded()).toBe(true);
    expect(sessionStorage.getItem(EMBED_KEY)).toBe('1');
  });

  it('is not on for a page that never asked', () => {
    window.history.replaceState(null, '', '/system?embed=no');
    expect(embedded()).toBe(false);
  });

  it('tells the frame, addressed to the desktop’s origin alone', () => {
    const posted: unknown[] = [];
    framedBy(posted);
    tellParent({ source: 'agentlab', type: 'badge', count: 3 });
    expect(posted).toEqual([[{ source: 'agentlab', type: 'badge', count: 3 }, APP]]);
  });

  it('tells nobody when it is not in a frame', () => {
    const post = vi.spyOn(window, 'postMessage');
    tellParent({ source: 'agentlab', type: 'ready' });
    expect(post).not.toHaveBeenCalled();
  });
});

describe('opening an address outside the hub', () => {
  it('in embed mode asks the frame to open it, so T3 opens it in the system browser', () => {
    window.history.replaceState(null, '', '/?embed=t3');
    const posted: unknown[] = [];
    framedBy(posted);
    const open = vi.spyOn(window, 'open');
    openOutside('https://github.com/o/r/pull/1');
    // oxlint-disable-next-line eslint/no-script-url -- the url the check must refuse
    openOutside('javascript:alert(1)');
    expect(posted).toEqual([[{ source: 'agentlab', type: 'open-url', url: 'https://github.com/o/r/pull/1' }, APP]]);
    expect(open).not.toHaveBeenCalled();
  });

  it('outside embed mode opens a tab, with no opener', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    openOutside('https://github.com/o/r');
    expect(open).toHaveBeenCalledWith('https://github.com/o/r', '_blank', 'noopener');
  });
});

describe('opening a chat', () => {
  it('in embed mode asks the frame to open it, never another app or tab', () => {
    window.history.replaceState(null, '', '/?embed=t3');
    const posted: unknown[] = [];
    framedBy(posted);
    const to = { app: vi.spyOn(go, 'app'), here: vi.spyOn(go, 'here'), tab: vi.spyOn(go, 'tab') };
    openT3('t3code://threads/env/chat-1', []);
    openT3('/api/agents/sara/t3?to=%2Fthreads%2Fenv%2Fchat-1', []);
    expect(posted).toEqual([
      [{ source: 'agentlab', type: 'open-thread', threadId: 'chat-1', environmentId: 'env' }, APP],
      [{ source: 'agentlab', type: 'open-thread', threadId: 'chat-1', environmentId: 'env' }, APP],
    ]);
    expect([to.app, to.here, to.tab].map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it('in embed mode a link that is not a thread opens as it does outside', () => {
    window.history.replaceState(null, '', '/?embed=t3');
    const posted: unknown[] = [];
    framedBy(posted);
    const tab = vi.spyOn(go, 'tab').mockReturnValue(true);
    openT3('/api/agents/sara/t3', []);
    expect(posted).toEqual([]);
    expect(tab).toHaveBeenCalledTimes(1);
  });
});
