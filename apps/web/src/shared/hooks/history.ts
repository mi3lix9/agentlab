import { useCallback, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { backLabel, backStep, stepsIn } from '@/shared/utils/back';

// Back on a phone is three things that must agree: the bar's back button, the browser's back and iOS's edge swipe.
// The button follows the hub's own history (lib/back). A sheet or dialog that is up takes a history entry of its own,
// so the browser's back and the edge swipe close it instead of leaving the page under it.

const TITLES = 'hub.titles';

function readTitles(): Record<number, string> {
  try {
    return JSON.parse(sessionStorage.getItem(TITLES) ?? '{}') as Record<number, string>;
  } catch {
    return {};
  }
}

/** Each history entry's screen title, by its number, so back can name where it returns to (kept across a reload). An
 * entry behind the current one was written when it was shown, so reading at render is never late. */
export function useBackLabel(title: string, parent: string | undefined): string | undefined {
  const { key } = useLocation();
  useEffect(() => {
    if (!title) return;
    const titles = readTitles();
    titles[stepsIn(window.history.state)] = title;
    try {
      sessionStorage.setItem(TITLES, JSON.stringify(titles));
    } catch {
      // private browsing: the labels fall back to the screens' parents
    }
  }, [title, key]);
  return parent === undefined ? undefined : backLabel(window.history.state, readTitles(), parent);
}

/** Goes back as the bar's back button does: through the hub's history, else up to `parent` in place. */
export function useBack(): (parent: string) => void {
  const navigate = useNavigate();
  return useCallback(
    (parent: string) => {
      const step = backStep(window.history.state, parent);
      if (step === -1) void navigate(-1);
      else void navigate(step, { replace: true });
    },
    [navigate],
  );
}

const MARK = 'hubSheet';
// the kit's sheets and dialogs (UI SDK's): a closing one keeps its element while it animates out
const OPEN_MODAL = '[aria-modal="true"]:not([data-closed])';

type State = Record<string, unknown> | null;
const keyOf = (state: unknown) => (state as State)?.key;
const marked = (state: unknown) => (state as State)?.[MARK] === true;

/**
 * While a sheet or dialog is up, the page's history entry has a copy of itself on top, marked as the sheet's. Back
 * off it closes the topmost sheet (as Escape does) and the router never hears of it; a sheet closed otherwise takes
 * its entry with it a moment later, so a page opened as it closes takes the entry's place and leaves nothing behind.
 * The router reads the address right after it writes one, so its writes always go through at once. Installed before
 * the router, so its popstate listener runs first. Returns its removal.
 */
export function guardSheets(): () => void {
  const { history } = window;
  const push = history.pushState.bind(history);
  const replace = history.replaceState.bind(history);
  // the key of the entry the sheet's entry sits on, while it does
  let armed: unknown = null;
  // a page was opened from inside a sheet: no new entry until every sheet is down
  let muted = false;
  // our own step off the sheet's entry, which the browser takes later
  let leaving = false;
  // the address the router last wrote over the sheet's entry, or while stepping off it: the page's entry takes it
  let carry: [unknown, string | URL | null | undefined] | null = null;
  let closing: ReturnType<typeof setTimeout> | undefined;

  const sheetUp = () => document.querySelector(OPEN_MODAL) !== null;
  const leave = () => {
    leaving = true;
    history.back();
  };
  const giveBack = () => {
    closing = undefined;
    if (armed === null || sheetUp()) return;
    armed = null;
    if (marked(history.state)) leave();
    else carry = null;
  };
  const sync = () => {
    const open = sheetUp();
    if (!open) muted = false;
    if (open && armed === null && !muted && !leaving) {
      armed = keyOf(history.state) ?? '';
      carry = null;
      push({ ...(history.state as State), [MARK]: true }, '');
    } else if (!open && armed !== null && closing === undefined) closing = setTimeout(giveBack, 0);
  };
  // back on the page's own entry, after the sheet's: it takes the address the router wrote meanwhile
  const landed = () => {
    if (carry) replace(carry[0], '', carry[1]);
    carry = null;
  };
  const closeTop = () => {
    const at = document.activeElement ?? document.body;
    at.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
  };

  history.pushState = (data, unused, url) => {
    if (!leaving && armed !== null && marked(history.state)) {
      // a page opened from inside the sheet takes the sheet's entry
      armed = null;
      muted = true;
      carry = null;
      replace(data, unused, url);
    } else {
      if (leaving) carry = [data, url];
      push(data, unused, url);
    }
  };
  history.replaceState = (data, unused, url) => {
    if (!leaving && armed !== null && marked(history.state) && !marked(data)) {
      // the page under the sheet changes its address: the sheet's entry says it now, the page's once the sheet goes
      carry = [data, url];
      replace({ ...(data as State), [MARK]: true }, unused, url);
    } else {
      if (leaving) carry = [data, url];
      replace(data, unused, url);
    }
  };
  const onPop = (e: PopStateEvent) => {
    if (leaving) {
      leaving = false;
      e.stopImmediatePropagation();
      landed();
      sync();
      return;
    }
    if (armed !== null) {
      const same = keyOf(e.state) === armed && !marked(e.state);
      armed = null;
      clearTimeout(closing);
      closing = undefined;
      closeTop();
      // a sheet that refuses to close (busy with its action) takes its entry again
      setTimeout(sync, 0);
      // one step back, onto the page under the sheet: only the sheet closes; further back, the router goes there too
      if (same) {
        e.stopImmediatePropagation();
        landed();
        return;
      }
      carry = null;
    }
    if (marked(e.state)) {
      // forward onto a closed sheet's entry: step back off it
      e.stopImmediatePropagation();
      leave();
    }
  };
  window.addEventListener('popstate', onPop, true);
  const observer = new MutationObserver(sync);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['aria-modal', 'data-closed'],
  });
  sync();
  return () => {
    observer.disconnect();
    clearTimeout(closing);
    window.removeEventListener('popstate', onPop, true);
    history.pushState = push;
    history.replaceState = replace;
  };
}
