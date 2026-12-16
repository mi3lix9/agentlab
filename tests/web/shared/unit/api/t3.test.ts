import { FAILED, go, openT3, WAIT_MS } from '@/shared/api/t3';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
const CHAT = 't3code://threads/env-sara/chat-1';
const WEB = '/api/agents/sara/t3?to=%2Fthreads%2Fenv-sara%2Fchat-1';
const agents = [{ agent: 'sara', environment: 'env-sara', phone: true, desktop: false }];

let visibility: DocumentVisibilityState = 'visible';
let focused = true;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(IPHONE);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  focused = true;
  localStorage.removeItem(FAILED);
  visibility = 'visible';
});

const watch = () => ({
  app: vi.spyOn(go, 'app').mockReturnValue(undefined),
  here: vi.spyOn(go, 'here').mockReturnValue(undefined),
  tab: vi.spyOn(go, 'tab').mockReturnValue(true),
});

describe('opening a chat in the app, then the web', () => {
  it('the app opened: the page went to the background, so nothing more happens', () => {
    const to = watch();
    openT3(CHAT, agents);
    expect(to.app).toHaveBeenCalledWith(CHAT);
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(WAIT_MS);
    expect(to.here).not.toHaveBeenCalled();
    expect(localStorage.getItem(FAILED)).toBeNull();
  });

  it('the app did not open (Safari can’t open the page): the web, signed in, and the app skipped next time', () => {
    const to = watch();
    openT3(CHAT, agents);
    vi.advanceTimersByTime(WAIT_MS - 1);
    expect(to.here).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(to.here).toHaveBeenCalledWith(WEB);
    expect(localStorage.getItem(FAILED)).not.toBeNull();
    openT3(CHAT, agents);
    expect(to.app).toHaveBeenCalledTimes(1);
    expect(to.tab).toHaveBeenCalledWith(WEB); // in the click: a new tab
  });

  it('another window took the focus (a computer’s app): it opened', () => {
    const to = watch();
    openT3(CHAT, agents);
    focused = false;
    vi.advanceTimersByTime(WAIT_MS);
    expect(to.here).not.toHaveBeenCalled();
  });

  it('with no app paired it goes straight to the web, here when a new tab is blocked', () => {
    const to = watch();
    to.tab.mockReturnValue(false);
    openT3(CHAT, [{ ...agents[0]!, phone: false }]);
    expect(to.app).not.toHaveBeenCalled();
    expect(to.tab).toHaveBeenCalledWith(WEB);
    expect(to.here).toHaveBeenCalledWith(WEB);
  });

  it('a chat of an agent that isn’t yours opens in the app as before; the hub’s own redirect on the web', () => {
    const to = watch();
    openT3('t3code://threads/env-other/x', agents);
    expect(to.app).toHaveBeenCalledWith('t3code://threads/env-other/x');
    openT3('/api/agents/sara/t3', agents);
    expect(to.tab).toHaveBeenCalledWith('/api/agents/sara/t3');
  });
});
