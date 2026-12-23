import { useEffect } from 'react';

// A newer hub app: this page's build (index.html's hub-build meta) against the hub's (/api/events, X-Hub-Build).

export type Step = 'reload' | 'offer' | 'none';

export interface Seen {
  /** this page's build: '' unbuilt (tests), 'dev' on Vite's dev server */
  mine: string;
  server: string;
  /** the app was just brought back from the background */
  returning: boolean;
  editing: boolean;
  /** the toast for this server build was already shown */
  offered: boolean;
  /** the build this tab last reloaded itself for */
  reloadedFor: string;
}

export function nextStep(s: Seen): Step {
  if (!s.mine || s.mine === 'dev' || !s.server || s.server === s.mine) return 'none';
  // a reload that still did not bring that build (a stale copy on the way) is not repeated on its own
  if (s.returning && !s.editing && s.reloadedFor !== s.server) return 'reload';
  return s.offered ? 'none' : 'offer';
}

const TEXT = 'textarea, input, [contenteditable=""], [contenteditable="true"]';
const NOT_TEXT = new Set([
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'range',
  'color',
  'file',
  'image',
  'hidden',
]);
const OPEN = '[role="dialog"][data-open], [role="alertdialog"][data-open], dialog[open]';

const isText = (el: Element) => el.matches(TEXT) && !(el instanceof HTMLInputElement && NOT_TEXT.has(el.type));
const holdsText = (el: Element) => {
  if (!isText(el)) return false;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)
    return !el.readOnly && !el.disabled && el.value.trim() !== '';
  return !!el.textContent.trim();
};

// the fields typed in since the page loaded: a Docket draft or a reply still holding its text
const typed = new Set<Element>();

/** Someone is mid-edit: a text field has focus, an open dialog or sheet holds text, or a field typed in still does. */
export function editing(): boolean {
  const active = document.activeElement;
  if (active && isText(active)) return true;
  if ([...document.querySelectorAll(OPEN)].some((d) => [...d.querySelectorAll(TEXT)].some(holdsText))) return true;
  for (const el of typed) if (!el.isConnected) typed.delete(el);
  return [...typed].some(holdsText);
}

const RETURN_MS = 15_000; // the hub's first word after coming back still counts as "on return"
const KEPT = 'hub.reloadedFor';
let server = '';
let returnedAt = -Infinity;
let offeredFor = '';
let offer: ((run: () => void) => void) | null = null;
let before: () => Promise<void> = () => Promise.resolve();

/** What runs before a reload for a newer app: what this device keeps of the old one goes. */
export function beforeReload(run: () => Promise<void>) {
  before = run;
}

const reload = () =>
  void before()
    .catch(() => undefined)
    .then(() => {
      location.reload();
    });

const mine = () => document.querySelector<HTMLMetaElement>('meta[name="hub-build"]')?.content ?? '';

function kept(): string {
  try {
    return sessionStorage.getItem(KEPT) ?? '';
  } catch {
    return '';
  }
}

function check() {
  const own = mine();
  if (!server || server === own) return;
  const step = nextStep({
    mine: own,
    server,
    returning: performance.now() - returnedAt < RETURN_MS,
    editing: editing(),
    offered: offeredFor === server,
    reloadedFor: kept(),
  });
  if (step === 'reload') {
    try {
      sessionStorage.setItem(KEPT, server);
    } catch {
      /* not kept: a second reload for this build may follow */
    }
    reload();
  } else if (step === 'offer' && offer) {
    offeredFor = server;
    offer(reload);
  }
}

/** The hub's build, as the stream or a reply names it. */
export function seenBuild(build: string | null | undefined) {
  if (!build) return;
  server = build;
  check();
}

/** The page came from this device, and the hub's own is of `build`: opening it counts as coming back. */
export function openedOld(build: string) {
  returnedAt = performance.now();
  seenBuild(build);
}

if (typeof document !== 'undefined') {
  document.addEventListener(
    'input',
    (e) => {
      if (e.target instanceof Element && isText(e.target)) typed.add(e.target);
    },
    true,
  );
  const back = () => {
    returnedAt = performance.now();
    check();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') back();
  });
  // a page restored from the back-forward cache comes back too
  addEventListener('pageshow', (e) => {
    if (e.persisted) back();
  });
}

/** What shows the offer: `text` with one action (`label`), kept until pressed or dismissed; `id` shows it once. */
export type Offer = (text: string, label: string, run: () => void, id: string) => void;

/** The toast that offers the newer app (once per build), from the app shell. */
export function useNewVersion(show: Offer) {
  useEffect(() => {
    offer = (run) => {
      show('A new version of the hub is ready', 'Reload', run, `hub-build-${server}`);
    };
    check();
    return () => {
      offer = null;
    };
  }, [show]);
}
