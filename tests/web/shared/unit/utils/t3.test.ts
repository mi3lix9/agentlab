import { deviceOf, isT3Link, opening, webRoute, type T3Agent } from '@/shared/utils/t3';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Version/19.0 Mobile Safari/604.1';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/19.0 Safari/605.1.15';
const CHAT = 't3code://threads/env-sara/chat-1';
const sara: T3Agent = { agent: 'sara', environment: 'env-sara', phone: true, desktop: false };

describe('opening a T3 chat', () => {
  it('the hub’s redirect goes to the chat, or to T3’s home', () => {
    expect(webRoute('sara')).toBe('/api/agents/sara/t3');
    expect(webRoute('sara', '/threads/env-sara/chat-1')).toBe('/api/agents/sara/t3?to=%2Fthreads%2Fenv-sara%2Fchat-1');
  });

  it('tells a phone from a computer, an iPad that says Macintosh included', () => {
    expect(deviceOf(IPHONE)).toBe('phone');
    expect(deviceOf('Mozilla/5.0 (Linux; Android 16; Pixel 10) Mobile')).toBe('phone');
    expect(deviceOf(MAC, 5)).toBe('phone');
    expect(deviceOf(MAC, 0)).toBe('desktop');
    expect(deviceOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('desktop');
  });

  it('tries the app first where one of this kind is paired with that agent', () => {
    expect(opening(CHAT, [sara], 'phone', false)).toEqual({
      app: CHAT,
      web: '/api/agents/sara/t3?to=%2Fthreads%2Fenv-sara%2Fchat-1',
    });
  });

  it('goes to the web, signed in, when no such app is paired or it failed here lately', () => {
    const web = { web: '/api/agents/sara/t3?to=%2Fthreads%2Fenv-sara%2Fchat-1' };
    expect(opening(CHAT, [sara], 'desktop', false)).toEqual(web);
    expect(opening(CHAT, [sara], 'phone', true)).toEqual(web);
  });

  it('leaves a link it can’t improve as it is: another person’s agent, not known yet, or no chat link', () => {
    expect(opening('t3code://threads/env-other/chat-1', [sara], 'phone', false)).toEqual({
      href: 't3code://threads/env-other/chat-1',
    });
    expect(opening(CHAT, undefined, 'phone', false)).toEqual({ href: CHAT });
    expect(opening('/api/agents/sara/t3', [sara], 'phone', false)).toEqual({ href: '/api/agents/sara/t3' });
  });

  it('knows its own links', () => {
    expect(isT3Link(CHAT)).toBe(true);
    expect(isT3Link('/api/agents/sara/t3')).toBe(true);
    expect(isT3Link('/api/agents/sara/t3?to=%2F')).toBe(true);
    expect(isT3Link('/api/agents/sara/t3x')).toBe(false);
    expect(isT3Link('/agents/sara')).toBe(false);
    expect(isT3Link('https://example.com')).toBe(false);
  });
});
